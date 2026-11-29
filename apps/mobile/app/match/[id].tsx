import { useCallback, useEffect, useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import {
  fromStroops,
  PvpEscrowClient,
  SorobanRpc,
  addressToScVal,
  type OnChainPot,
} from '@lyricsflip-toolkit/sdk';
import { Body, Button, ErrorText, Screen, Title } from '../../src/components/ui';
import { GuessForm } from '../../src/components/GuessForm';
import { LyricCard } from '../../src/components/LyricCard';
import { usePlaySession } from '../../src/hooks/usePlaySession';
import type { Wager } from '../../src/lib/api';
import { NETWORK_PASSPHRASE, PVP_ESCROW_CONTRACT_ID, assertTestNetwork } from '../../src/lib/config';
import { useSession } from '../../src/lib/session';
import { getTestTokens } from '../../src/lib/test-tokens';
import { signEnvelope } from '../../src/lib/wallet';

/**
 * A head-to-head match. If it's staked, each player stakes first (signing
 * with the device wallet); play starts once the server confirms both stakes.
 * The server decides the winner and settles; this screen only shows it.
 */
export default function Match() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { api, user, wallet } = useSession();
  const { session, lyric, outcome, error, guess } = usePlaySession(id, 1500);
  const [wager, setWager] = useState<Wager | null>(null);
  const [staking, setStaking] = useState(false);
  const [stakeError, setStakeError] = useState<string | null>(null);

  // Issue #119: whether the player holds enough of the stake token to stake.
  const [balanceState, setBalanceState] = useState<'loading' | 'sufficient' | 'insufficient'>('loading');
  // Issue #118: on-chain pot for reclaiming a stake past its deadline.
  const [pot, setPot] = useState<OnChainPot | null>(null);
  const [deadlinePassed, setDeadlinePassed] = useState(false);
  const [reclaiming, setReclaiming] = useState(false);
  const [reclaimError, setReclaimError] = useState<string | null>(null);
  const [tokens, setTokens] = useState<string | null>(null);

  const iAmA = wager && user ? wager.playerAId === user.id : false;
  const iStaked = wager ? Boolean(iAmA ? wager.playerAStakedAt : wager.playerBStakedAt) : false;
  const canStake = Boolean(wager && balanceState === 'sufficient');
  const canReclaim = Boolean(iStaked && wager && pot && pot.status === 'staked' && deadlinePassed);

  const loadWager = useCallback(async () => {
    const res = await api.wagers.list().catch(() => [] as Wager[]);
    setWager(res.find((w) => w.matchId === id) ?? null);
  }, [api, id]);

  useEffect(() => {
    void loadWager();
    if (session?.status !== 'waiting') return;
    const timer = setInterval(() => void loadWager(), 1500);
    return () => clearInterval(timer);
  }, [loadWager, session?.status]);

  useEffect(() => {
    if (session?.status === 'finished') router.replace(`/results/${id}`);
  }, [session?.status, id, router]);

  // Issue #119: read the player's stake-token balance before enabling staking.
  useEffect(() => {
    let active = true;
    async function load() {
      if (!wager || !wallet) {
        setBalanceState('loading');
        return;
      }
      try {
        const info = await api.faucet.info();
        if (!info.enabled || !info.asset || !info.rpcUrl || !info.networkPassphrase) {
          setBalanceState('loading');
          return;
        }
        assertTestNetwork(info.networkPassphrase);
        const [, issuer] = info.asset.split(':');
        const rpc = new SorobanRpc({ rpcUrl: info.rpcUrl, networkPassphrase: info.networkPassphrase });
        const balanceRaw = await rpc.read(issuer, 'balance', [addressToScVal(wallet.publicKey())]);
        const balance = BigInt(balanceRaw as unknown as string | number);
        if (!active) return;
        setBalanceState(balance >= BigInt(wager.stakeAmount) ? 'sufficient' : 'insufficient');
      } catch {
        if (!active) return;
        setBalanceState('loading');
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [wager, wallet, api]);

  // Issue #118: load the on-chain pot so a staked player can reclaim past deadline.
  useEffect(() => {
    let active = true;
    async function load() {
      if (!wager || !wallet || !PVP_ESCROW_CONTRACT_ID || !iStaked || session?.status !== 'waiting') {
        return;
      }
      try {
        const info = await api.faucet.info();
        const rpc = new SorobanRpc({
          rpcUrl: info.rpcUrl ?? '',
          networkPassphrase: info.networkPassphrase ?? NETWORK_PASSPHRASE,
        });
        const client = new PvpEscrowClient(rpc, PVP_ESCROW_CONTRACT_ID);
        const [p, latest] = await Promise.all([
          client.getPot(wager.id),
          rpc.server.getLatestLedger(),
        ]);
        if (!active) return;
        setPot(p);
        setDeadlinePassed(Boolean(p && p.status === 'staked' && latest.sequence >= p.deadlineLedger));
      } catch {
        // best-effort; the reclaim button stays hidden
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [wager, wallet, api, session?.status, iStaked]);

  async function stake() {
    if (!wager || !wallet) return;
    setStaking(true);
    setStakeError(null);
    try {
      const { transaction } = await api.wagers.stakeTransaction(wager.id);
      const signed = transaction
        ? signEnvelope(wallet, transaction.transactionXdr, transaction.networkPassphrase)
        : undefined;
      setWager(await api.wagers.stake(wager.id, signed));
    } catch (err) {
      setStakeError((err as Error).message);
    } finally {
      setStaking(false);
    }
  }

  async function claimTestTokens() {
    if (!wallet) return;
    setStakeError(null);
    try {
      setTokens(`Received ${await getTestTokens(api, wallet)}`);
    } catch (err) {
      setStakeError((err as Error).message);
    }
  }

  async function reclaim() {
    if (!wager || !wallet || !PVP_ESCROW_CONTRACT_ID || !pot) return;
    setReclaiming(true);
    setReclaimError(null);
    try {
      const info = await api.faucet.info();
      const rpc = new SorobanRpc({
        rpcUrl: info.rpcUrl ?? '',
        networkPassphrase: info.networkPassphrase ?? NETWORK_PASSPHRASE,
      });
      const client = new PvpEscrowClient(rpc, PVP_ESCROW_CONTRACT_ID);
      const tx = await client.buildClaimRefund(wager.id, wallet.publicKey());
      client.assertIsClaimRefund(tx, wager.id, wallet.publicKey());
      const submission = await rpc.signAndSubmit(tx, [wallet]);
      if (submission.status === 'failed') {
        throw new Error(submission.error ?? 'claim_refund failed on-chain');
      }
      setWager(await api.wagers.get(wager.id));
    } catch (err) {
      setReclaimError((err as Error).message);
    } finally {
      setReclaiming(false);
    }
  }

  if (session?.status === 'waiting' || session?.status === 'cancelled') {
    return (
      <Screen>
        <Title>Stakes</Title>
        {wager ? (
          <Body>
            {fromStroops(wager.stakeAmount)} test tokens each · {wager.status.replace('_', ' ')}
          </Body>
        ) : null}
        {session.status === 'cancelled' ? (
          <Body muted>The match was cancelled. Any stake was returned.</Body>
        ) : iStaked ? (
          <>
            <Body muted>You're in. Waiting for your opponent's stake…</Body>
            {canReclaim ? (
              <>
                <Button
                  label="Reclaim my stake"
                  variant="secondary"
                  onPress={reclaim}
                  busy={reclaiming}
                  disabled={!canReclaim}
                />
                {reclaimError ? <ErrorText>{reclaimError}</ErrorText> : null}
              </>
            ) : null}
          </>
        ) : balanceState === 'insufficient' ? (
          <>
            <Body muted>
              Insufficient balance to stake. Get free test tokens to cover the
              {fromStroops(wager!.stakeAmount)} entry.
            </Body>
            <Button label="Get free test tokens" variant="secondary" onPress={claimTestTokens} />
            {tokens ? <Body muted>{tokens}</Body> : null}
          </>
        ) : (
          <Button
            label="Stake and ready up"
            onPress={stake}
            busy={staking}
            disabled={!canStake || balanceState === 'loading'}
          />
        )}
        {stakeError ? <ErrorText>{stakeError}</ErrorText> : null}
        {tokens && !iStaked && balanceState !== 'insufficient' ? <Body muted>{tokens}</Body> : null}
      </Screen>
    );
  }

  const [a, b] = session?.playerIds ?? [];
  return (
    <Screen>
      <Title>Round {session?.currentRound ?? '–'} / 10</Title>
      <Body muted>
        You {session && user ? (session.scores[user.id] ?? 0) : 0} · Opponent{' '}
        {session && user ? (session.scores[user.id === a ? b : a] ?? 0) : 0}
      </Body>
      {lyric ? <LyricCard lyric={lyric} outcome={outcome} /> : <Body muted>Loading…</Body>}
      <GuessForm onGuess={guess} disabled={session?.status !== 'active'} />
      {tokens ? <Body muted>{tokens}</Body> : null}
      <ErrorText>{error}</ErrorText>
    </Screen>
  );
}
