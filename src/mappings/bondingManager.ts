import { store } from "@graphprotocol/graph-ts";
import {
  convertFromDecimal,
  convertToDecimal,
  createOrLoadDelegator,
  createOrLoadPool,
  createOrLoadProtocol,
  createOrLoadRound,
  createOrLoadTransactionFromEvent,
  createOrLoadTranscoder,
  EMPTY_ADDRESS,
  getBlockNum,
  latestCumulativeRewardFactor,
  makeEventId,
  makeUnbondingLockId,
  MAXIMUM_VALUE_UINT256,
  ONE_BI,
  percOf,
  PRECISE_PERC_DIVISOR,
  precisePercOf,
  ZERO_BI,
} from "../../utils/helpers";
// Import event types from the registrar contract ABIs
import {
  Bond,
  BondingManager,
  EarningsClaimed,
  ParameterUpdate,
  Rebond,
  Reward,
  RewardCallerSet,
  ThirdPartyBonderAuthorization as ThirdPartyBonderAuthorizationEventParam,
  TranscoderActivated,
  TranscoderDeactivated,
  TranscoderSlashed,
  TranscoderUpdate,
  TransferBond,
  Unbond,
  WithdrawFees,
  WithdrawStake,
} from "../types/BondingManager/BondingManager";
import {
  BondEvent,
  DelegatorSnapshot,
  EarningsClaimedEvent,
  ParameterUpdateEvent,
  RebondEvent,
  RewardCallerSetEvent,
  RewardEvent,
  ThirdPartyBonderAuthorization,
  ThirdPartyBonderAuthorizationEvent,
  TranscoderActivatedEvent,
  TranscoderDeactivatedEvent,
  TranscoderSlashedEvent,
  TranscoderUpdateEvent,
  TransferBondEvent,
  UnbondEvent,
  UnbondingLock,
  WithdrawFeesEvent,
  WithdrawStakeEvent,
} from "../types/schema";

export function bond(event: Bond): void {
  let bondingManager = BondingManager.bind(event.address);
  let delegateData = bondingManager.getDelegator(event.params.newDelegate);
  let delegatorData = bondingManager.getDelegator(event.params.delegator);
  let round = createOrLoadRound(getBlockNum());
  let transcoder = createOrLoadTranscoder(
    event.params.newDelegate.toHex(),
    event.block.timestamp.toI32()
  );
  let delegate = createOrLoadDelegator(
    event.params.newDelegate.toHex(),
    event.block.timestamp.toI32()
  );
  // When self-bonding, delegate and delegator are the same entity. Share one
  // object so saving delegator doesn't overwrite delegate's delegatedAmount.
  let delegator =
    event.params.delegator.toHex() == event.params.newDelegate.toHex()
      ? delegate
      : createOrLoadDelegator(
          event.params.delegator.toHex(),
          event.block.timestamp.toI32()
        );
  let protocol = createOrLoadProtocol();

  // If self delegating, set status and assign reference to self
  if (event.params.delegator.toHex() == event.params.newDelegate.toHex()) {
    transcoder.status = "Registered";
    transcoder.delegator = event.params.delegator.toHex();
  }

  // Changing delegate
  if (
    event.params.bondedAmount
      .minus(event.params.additionalAmount)
      .gt(ZERO_BI) &&
    event.params.oldDelegate.toHex() != event.params.newDelegate.toHex()
  ) {
    let oldTranscoder = createOrLoadTranscoder(
      event.params.oldDelegate.toHex(),
      event.block.timestamp.toI32()
    );
    // Moving stake off a self-delegation: oldDelegate is the delegator itself,
    // so share the object for the same reason as above.
    let oldDelegate =
      event.params.oldDelegate.toHex() == event.params.delegator.toHex()
        ? delegator
        : createOrLoadDelegator(
            event.params.oldDelegate.toHex(),
            event.block.timestamp.toI32()
          );
    let oldDelegateData = bondingManager.getDelegator(event.params.oldDelegate);

    // if previous delegate was itself, set status and unassign reference to self
    if (event.params.oldDelegate.toHex() == event.params.delegator.toHex()) {
      oldTranscoder.status = "NotRegistered";
      oldTranscoder.delegator = null;
    }

    oldTranscoder.totalStake = convertToDecimal(oldDelegateData.value3);
    oldDelegate.delegatedAmount = convertToDecimal(oldDelegateData.value3);

    oldDelegate.save();
    oldTranscoder.save();

    // keep track of how much stake moved during this round.
    round.movedStake = round.movedStake.plus(
      convertToDecimal(delegatorData.value0).minus(
        convertToDecimal(event.params.additionalAmount)
      )
    );

    // keep track of how much new stake was introduced this round
    round.newStake = round.newStake.plus(
      convertToDecimal(event.params.additionalAmount)
    );
  }

  // if the old delegate is the empty address, this is a new delegator
  if (event.params.oldDelegate.toHex() === EMPTY_ADDRESS.toHex()) {
    round.delegatorsCount = round.delegatorsCount.plus(ONE_BI);
    protocol.delegatorsCount = protocol.delegatorsCount.plus(ONE_BI);
  }

  transcoder.totalStake = convertToDecimal(delegateData.value3);
  delegate.delegatedAmount = convertToDecimal(delegateData.value3);

  delegator.delegate = event.params.newDelegate.toHex();
  delegator.lastClaimRound = round.id;
  delegator.bondedAmount = convertToDecimal(event.params.bondedAmount);
  delegator.fees = convertToDecimal(delegatorData.value1);
  delegator.startRound = delegatorData.value4;
  delegator.principal = delegator.principal.plus(
    convertToDecimal(event.params.additionalAmount)
  );

  // Compute shares: bondedAmount * 10^27 / crf[lastClaimRound]
  delegator.shares = event.params.bondedAmount
    .times(PRECISE_PERC_DIVISOR)
    .div(
      latestCumulativeRewardFactor(event.params.newDelegate.toHex(), round.id)
    );

  round.save();
  delegate.save();
  delegator.save();
  transcoder.save();
  protocol.save();

  // Save delegator snapshot for historical stake/reward computation
  let snapshotId = event.params.delegator.toHex() + "-" + round.id;
  let snapshot = new DelegatorSnapshot(snapshotId);
  snapshot.delegator = event.params.delegator.toHex();
  snapshot.delegate = event.params.newDelegate.toHex();
  snapshot.bondedAmount = delegator.bondedAmount;
  snapshot.shares = delegator.shares;
  snapshot.round = round.id;
  snapshot.timestamp = event.block.timestamp.toI32();
  snapshot.save();

  createOrLoadTransactionFromEvent(event);

  let bondEvent = new BondEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  bondEvent.transaction = event.transaction.hash.toHex();
  bondEvent.timestamp = event.block.timestamp.toI32();
  bondEvent.round = round.id;
  bondEvent.newDelegate = event.params.newDelegate.toHex();
  bondEvent.oldDelegate = event.params.oldDelegate.toHex();
  bondEvent.delegator = event.params.delegator.toHex();
  bondEvent.bondedAmount = convertToDecimal(event.params.bondedAmount);
  bondEvent.additionalAmount = convertToDecimal(event.params.additionalAmount);
  bondEvent.save();
}

export function transferBond(event: TransferBond): void {
  let round = createOrLoadRound(getBlockNum());
  let delegator = createOrLoadDelegator(
    event.params.newDelegator.toHex(),
    event.block.timestamp.toI32()
  );
  let oldUniqueUnbondingLockId = makeUnbondingLockId(
    event.params.oldDelegator,
    event.params.oldUnbondingLockId
  );
  let newUniqueUnbondingLockId = makeUnbondingLockId(
    event.params.newDelegator,
    event.params.newUnbondingLockId
  );

  // update delegator's principal
  delegator.principal = delegator.principal.plus(
    convertToDecimal(event.params.amount)
  );

  delegator.save();

  // Add unbonding lock for new delegator since it was transferred from the old delegator
  let newUnbondingLock = UnbondingLock.load(newUniqueUnbondingLockId);
  if (newUnbondingLock === null) {
    newUnbondingLock = new UnbondingLock(newUniqueUnbondingLockId);
  }

  let oldUnbondingLock = UnbondingLock.load(oldUniqueUnbondingLockId);
  if (oldUnbondingLock === null) {
    oldUnbondingLock = new UnbondingLock(oldUniqueUnbondingLockId);
  }

  newUnbondingLock.unbondingLockId = event.params.newUnbondingLockId.toI32();
  newUnbondingLock.delegator = event.params.newDelegator.toHex();
  newUnbondingLock.sender = event.params.oldDelegator.toHex();
  newUnbondingLock.delegate = oldUnbondingLock.delegate;
  newUnbondingLock.withdrawRound = oldUnbondingLock.withdrawRound;
  newUnbondingLock.amount = convertToDecimal(event.params.amount);

  newUnbondingLock.save();

  // Remove unbonding lock for old delegator since it has been transferred to the new delegator
  store.remove("UnbondingLock", oldUniqueUnbondingLockId);

  createOrLoadTransactionFromEvent(event);
  let transferBondEvent = new TransferBondEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  transferBondEvent.transaction = event.transaction.hash.toHex();
  transferBondEvent.timestamp = event.block.timestamp.toI32();
  transferBondEvent.round = round.id;
  transferBondEvent.amount = convertToDecimal(event.params.amount);
  transferBondEvent.newDelegator = event.params.newDelegator.toHex();
  transferBondEvent.oldDelegator = event.params.oldDelegator.toHex();
  transferBondEvent.newUnbondingLockId =
    event.params.newUnbondingLockId.toI32();
  transferBondEvent.oldUnbondingLockId =
    event.params.oldUnbondingLockId.toI32();
  transferBondEvent.save();
}

export function thirdPartyBonderAuthorization(
  event: ThirdPartyBonderAuthorizationEventParam
): void {
  let round = createOrLoadRound(getBlockNum());
  let delegator = event.params.delegator.toHex();
  let bonder = event.params.bonder.toHex();

  // Remove the pair on revoke since the event below keeps the history
  let id = delegator + "-" + bonder;
  if (event.params.authorized) {
    let authorization = new ThirdPartyBonderAuthorization(id);
    authorization.delegator = delegator;
    authorization.bonder = bonder;
    authorization.authorizedTimestamp = event.block.timestamp.toI32();
    authorization.save();
  } else {
    store.remove("ThirdPartyBonderAuthorization", id);
  }

  createOrLoadTransactionFromEvent(event);
  let authorizationEvent = new ThirdPartyBonderAuthorizationEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  authorizationEvent.transaction = event.transaction.hash.toHex();
  authorizationEvent.timestamp = event.block.timestamp.toI32();
  authorizationEvent.round = round.id;
  authorizationEvent.delegator = delegator;
  authorizationEvent.bonder = bonder;
  authorizationEvent.authorized = event.params.authorized;
  authorizationEvent.save();
}

// Handler for Unbond events
export function unbond(event: Unbond): void {
  let bondingManager = BondingManager.bind(event.address);
  let uniqueUnbondingLockId = makeUnbondingLockId(
    event.params.delegator,
    event.params.unbondingLockId
  );
  let withdrawRound = event.params.withdrawRound;
  let amount = convertToDecimal(event.params.amount);
  let delegator = createOrLoadDelegator(
    event.params.delegator.toHex(),
    event.block.timestamp.toI32()
  );
  let delegateData = bondingManager.getDelegator(event.params.delegate);
  let round = createOrLoadRound(getBlockNum());
  let transcoder = createOrLoadTranscoder(
    event.params.delegate.toHex(),
    event.block.timestamp.toI32()
  );
  // When unbonding self-stake, delegate and delegator are the same entity.
  // Share one object so saving delegator doesn't overwrite delegatedAmount.
  let delegate =
    event.params.delegate.toHex() == event.params.delegator.toHex()
      ? delegator
      : createOrLoadDelegator(
          event.params.delegate.toHex(),
          event.block.timestamp.toI32()
        );
  let unbondingLock = UnbondingLock.load(uniqueUnbondingLockId);
  if (unbondingLock === null) {
    unbondingLock = new UnbondingLock(uniqueUnbondingLockId);
  }
  let protocol = createOrLoadProtocol();

  delegate.delegatedAmount = convertToDecimal(delegateData.value3);
  transcoder.totalStake = convertToDecimal(delegateData.value3);

  let delegatorData = bondingManager.getDelegator(event.params.delegator);
  delegator.lastClaimRound = round.id;
  delegator.bondedAmount = convertToDecimal(delegatorData.value0);
  delegator.fees = convertToDecimal(delegatorData.value1);
  delegator.startRound = delegatorData.value4;
  delegator.unbonded = delegator.unbonded.plus(
    convertToDecimal(event.params.amount)
  );

  // Compute shares from new bonded amount
  if (delegatorData.value0.isZero()) {
    delegator.shares = ZERO_BI;
  } else {
    delegator.shares = delegatorData.value0
      .times(PRECISE_PERC_DIVISOR)
      .div(
        latestCumulativeRewardFactor(event.params.delegate.toHex(), round.id)
      );
  }

  // Delegator no longer delegated to anyone if it does not have a bonded amount
  // so remove it from delegate
  if (delegatorData.value0.isZero()) {
    // If unbonding from self and no longer has a bonded amount
    // update transcoder status and delegator
    if (event.params.delegator.toHex() == event.params.delegate.toHex()) {
      transcoder.status = "NotRegistered";
      transcoder.delegator = null;
    }

    // Update delegator's delegate
    delegator.delegate = null;

    round.delegatorsCount = round.delegatorsCount.minus(ONE_BI);
    protocol.delegatorsCount = protocol.delegatorsCount.minus(ONE_BI);
  }

  unbondingLock.unbondingLockId = event.params.unbondingLockId.toI32();
  unbondingLock.delegator = event.params.delegator.toHex();
  unbondingLock.sender = event.params.delegator.toHex();
  unbondingLock.delegate = event.params.delegate.toHex();
  unbondingLock.withdrawRound = withdrawRound;
  unbondingLock.amount = amount;

  // Apply store updates
  delegate.save();
  transcoder.save();
  unbondingLock.save();
  delegator.save();
  protocol.save();
  round.save();

  // Save delegator snapshot for historical stake/reward computation
  let snapshotId = event.params.delegator.toHex() + "-" + round.id;
  let snapshot = new DelegatorSnapshot(snapshotId);
  snapshot.delegator = event.params.delegator.toHex();
  snapshot.delegate = delegator.delegate;
  snapshot.bondedAmount = delegator.bondedAmount;
  snapshot.shares = delegator.shares;
  snapshot.round = round.id;
  snapshot.timestamp = event.block.timestamp.toI32();
  snapshot.save();

  createOrLoadTransactionFromEvent(event);

  let unbondEvent = new UnbondEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  unbondEvent.transaction = event.transaction.hash.toHex();
  unbondEvent.timestamp = event.block.timestamp.toI32();
  unbondEvent.round = round.id;
  unbondEvent.amount = amount;
  unbondEvent.withdrawRound = unbondingLock.withdrawRound;
  unbondEvent.unbondingLockId = event.params.unbondingLockId.toI32();
  unbondEvent.delegate = event.params.delegate.toHex();
  unbondEvent.delegator = delegator.id;
  unbondEvent.save();
}

// Handler for Rebond events
export function rebond(event: Rebond): void {
  let bondingManager = BondingManager.bind(event.address);
  let round = createOrLoadRound(getBlockNum());
  let transcoder = createOrLoadTranscoder(
    event.params.delegate.toHex(),
    event.block.timestamp.toI32()
  );
  let delegate = createOrLoadDelegator(
    event.params.delegate.toHex(),
    event.block.timestamp.toI32()
  );
  // When rebonding to self, delegate and delegator are the same entity. Share
  // one object so saving delegator doesn't overwrite delegatedAmount.
  let delegator =
    event.params.delegator.toHex() == event.params.delegate.toHex()
      ? delegate
      : createOrLoadDelegator(
          event.params.delegator.toHex(),
          event.block.timestamp.toI32()
        );
  let delegateData = bondingManager.getDelegator(event.params.delegate);
  let protocol = createOrLoadProtocol();
  let uniqueUnbondingLockId = makeUnbondingLockId(
    event.params.delegator,
    event.params.unbondingLockId
  );
  let unbondingLock = UnbondingLock.load(uniqueUnbondingLockId);

  // If rebonding from unbonded
  if (!delegator.delegate) {
    // If self-bonding then update transcoder status
    if (event.params.delegate.toHex() == event.params.delegator.toHex()) {
      transcoder.status = "Registered";
      transcoder.delegator = event.params.delegator.toHex();
    }

    round.delegatorsCount = round.delegatorsCount.plus(ONE_BI);
    protocol.delegatorsCount = protocol.delegatorsCount.plus(ONE_BI);
  }

  // update delegator
  let delegatorData = bondingManager.getDelegator(event.params.delegator);
  delegator.delegate = event.params.delegate.toHex();
  delegator.startRound = delegatorData.value4;
  delegator.lastClaimRound = round.id;
  delegator.bondedAmount = convertToDecimal(delegatorData.value0);
  delegator.fees = convertToDecimal(delegatorData.value1);

  // Compute shares: bondedAmount * 10^27 / crf[lastClaimRound]
  delegator.shares = delegatorData.value0
    .times(PRECISE_PERC_DIVISOR)
    .div(latestCumulativeRewardFactor(event.params.delegate.toHex(), round.id));

  // If the sender field for the lock is equal to the delegator's address then
  // we know that this is an unbonding lock the delegator created by calling
  // unbond() and if it is not then we know that this is an unbonding lock created
  // by transferBond(). In the latter case, we wouldn't need to subtract from unbonded.
  if (unbondingLock && unbondingLock.sender == event.params.delegator.toHex()) {
    delegator.unbonded = delegator.unbonded.minus(
      convertToDecimal(event.params.amount)
    );
  }

  // update delegate
  delegate.delegatedAmount = convertToDecimal(delegateData.value3);
  transcoder.totalStake = convertToDecimal(delegateData.value3);

  // Apply store updates
  delegate.save();
  transcoder.save();
  delegator.save();
  protocol.save();

  // Save delegator snapshot for historical stake/reward computation
  let snapshotId = event.params.delegator.toHex() + "-" + round.id;
  let snapshot = new DelegatorSnapshot(snapshotId);
  snapshot.delegator = event.params.delegator.toHex();
  snapshot.delegate = event.params.delegate.toHex();
  snapshot.bondedAmount = delegator.bondedAmount;
  snapshot.shares = delegator.shares;
  snapshot.round = round.id;
  snapshot.timestamp = event.block.timestamp.toI32();
  snapshot.save();

  if (unbondingLock) {
    store.remove("UnbondingLock", uniqueUnbondingLockId);
  }

  createOrLoadTransactionFromEvent(event);

  let rebondEvent = new RebondEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  rebondEvent.transaction = event.transaction.hash.toHex();
  rebondEvent.timestamp = event.block.timestamp.toI32();
  rebondEvent.round = round.id;
  rebondEvent.delegator = delegator.id;
  rebondEvent.delegate = delegate.id;
  rebondEvent.amount = convertToDecimal(event.params.amount);
  rebondEvent.unbondingLockId = event.params.unbondingLockId.toI32();
  rebondEvent.save();
}

// Handler for WithdrawStake events
export function withdrawStake(event: WithdrawStake): void {
  let round = createOrLoadRound(getBlockNum());

  let uniqueUnbondingLockId = makeUnbondingLockId(
    event.params.delegator,
    event.params.unbondingLockId
  );
  store.remove("UnbondingLock", uniqueUnbondingLockId);

  createOrLoadTransactionFromEvent(event);

  let withdrawStakeEvent = new WithdrawStakeEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  withdrawStakeEvent.transaction = event.transaction.hash.toHex();
  withdrawStakeEvent.timestamp = event.block.timestamp.toI32();
  withdrawStakeEvent.round = round.id;
  withdrawStakeEvent.amount = convertToDecimal(event.params.amount);
  withdrawStakeEvent.unbondingLockId = event.params.unbondingLockId.toI32();
  withdrawStakeEvent.delegator = event.params.delegator.toHex();
  withdrawStakeEvent.save();
}

export function withdrawFees(event: WithdrawFees): void {
  let bondingManager = BondingManager.bind(event.address);
  let delegator = createOrLoadDelegator(
    event.params.delegator.toHex(),
    event.block.timestamp.toI32()
  );
  let delegatorData = bondingManager.getDelegator(event.params.delegator);
  let round = createOrLoadRound(getBlockNum());

  createOrLoadTransactionFromEvent(event);

  let withdrawFeesEvent = new WithdrawFeesEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  withdrawFeesEvent.transaction = event.transaction.hash.toHex();
  withdrawFeesEvent.timestamp = event.block.timestamp.toI32();
  withdrawFeesEvent.round = round.id;
  withdrawFeesEvent.amount = convertToDecimal(event.params.amount);
  withdrawFeesEvent.recipient = event.params.recipient.toHex();
  withdrawFeesEvent.delegator = event.params.delegator.toHex();
  withdrawFeesEvent.save();

  delegator.bondedAmount = convertToDecimal(delegatorData.value0);
  delegator.fees = convertToDecimal(delegatorData.value1);
  delegator.withdrawnFees = delegator.withdrawnFees.plus(
    withdrawFeesEvent.amount
  );
  delegator.lastClaimRound = round.id;
  delegator.save();
}

export function parameterUpdate(event: ParameterUpdate): void {
  let bondingManager = BondingManager.bind(event.address);
  let protocol = createOrLoadProtocol();

  if (event.params.param == "unbondingPeriod") {
    protocol.unbondingPeriod = bondingManager.unbondingPeriod();
  }

  if (event.params.param == "numActiveTranscoders") {
    protocol.numActiveTranscoders = bondingManager.getTranscoderPoolMaxSize();
  }

  protocol.save();

  createOrLoadTransactionFromEvent(event);

  let parameterUpdateEvent = new ParameterUpdateEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  parameterUpdateEvent.transaction = event.transaction.hash.toHex();
  parameterUpdateEvent.timestamp = event.block.timestamp.toI32();
  parameterUpdateEvent.param = event.params.param;
  parameterUpdateEvent.round = protocol.currentRound;
  parameterUpdateEvent.save();
}

// Handler for Reward events
export function reward(event: Reward): void {
  let transcoder = createOrLoadTranscoder(
    event.params.transcoder.toHex(),
    event.block.timestamp.toI32()
  );
  let delegate = createOrLoadDelegator(
    event.params.transcoder.toHex(),
    event.block.timestamp.toI32()
  );
  let round = createOrLoadRound(getBlockNum());
  let pool = createOrLoadPool(round.id, event.params.transcoder.toHex());
  let protocol = createOrLoadProtocol();

  delegate.delegatedAmount = delegate.delegatedAmount.plus(
    convertToDecimal(event.params.amount)
  );

  transcoder.totalStake = transcoder.totalStake.plus(
    convertToDecimal(event.params.amount)
  );
  transcoder.lastRewardRound = round.id;

  // Compute cumulative reward factor (matches on-chain PreciseMathUtils)
  // The pool's CRF was propagated from the previous round during pool creation,
  // so it already contains the correct previous cumulative reward factor.
  let prevCRF = pool.cumulativeRewardFactor;
  if (prevCRF.equals(ZERO_BI)) {
    prevCRF = PRECISE_PERC_DIVISOR; // default: 10^27 = percPoints(1,1)
  }

  // The contract sets the pool's commission to the transcoder's current
  // rewardCut/feeShare when reward() runs (rewardWithHint's setCommission),
  // so a mid-round TranscoderUpdate applies to this round's rewards
  pool.feeShare = transcoder.feeShare;
  pool.rewardCut = transcoder.rewardCut;

  let totalRewardTokens = event.params.amount; // raw BigInt in wei
  let transcoderCommission = percOf(totalRewardTokens, pool.rewardCut);
  let delegatorsRewards = totalRewardTokens.minus(transcoderCommission);

  // Snapshot the commission that is active this round, as the contract does
  // at the start of updateTranscoderWithRewards
  transcoder.activeCumulativeRewards = transcoder.pendingRewardCommission;

  // Compute rewards earned by the transcoder's own staked commission
  let totalStakeBI = convertFromDecimal(pool.totalStake);
  let transcoderRewardStakeRewards = ZERO_BI;
  if (totalStakeBI.gt(ZERO_BI)) {
    transcoderRewardStakeRewards = precisePercOf(
      delegatorsRewards,
      transcoder.activeCumulativeRewards,
      totalStakeBI
    );
  }

  // Accumulate orchestrator reward commission (rewardCut + rewards on staked commission)
  transcoder.pendingRewardCommission = transcoder.pendingRewardCommission
    .plus(transcoderCommission)
    .plus(transcoderRewardStakeRewards);
  transcoder.lifetimeRewardCommission = transcoder.lifetimeRewardCommission
    .plus(transcoderCommission)
    .plus(transcoderRewardStakeRewards);
  if (totalStakeBI.gt(ZERO_BI)) {
    pool.cumulativeRewardFactor = prevCRF.plus(
      precisePercOf(prevCRF, delegatorsRewards, totalStakeBI)
    );
  } else {
    pool.cumulativeRewardFactor = prevCRF;
  }

  pool.rewardTokens = convertToDecimal(event.params.amount);

  transcoder.save();
  delegate.save();
  pool.save();
  protocol.save();

  createOrLoadTransactionFromEvent(event);

  let rewardEvent = new RewardEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  rewardEvent.transaction = event.transaction.hash.toHex();
  rewardEvent.timestamp = event.block.timestamp.toI32();
  rewardEvent.round = round.id;
  rewardEvent.rewardTokens = convertToDecimal(event.params.amount);
  rewardEvent.delegate = event.params.transcoder.toHex();
  rewardEvent.save();
}

// Handler for TranscoderSlashed events
export function transcoderSlashed(event: TranscoderSlashed): void {
  let transcoder = createOrLoadTranscoder(
    event.params.transcoder.toHex(),
    event.block.timestamp.toI32()
  );
  let bondingManager = BondingManager.bind(event.address);
  let round = createOrLoadRound(getBlockNum());
  let delegateData = bondingManager.getDelegator(event.params.transcoder);

  // Update transcoder total stake
  transcoder.totalStake = convertToDecimal(delegateData.value3);

  // Apply store updates
  transcoder.save();

  createOrLoadTransactionFromEvent(event);

  let transcoderSlashedEvent = new TranscoderSlashedEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  transcoderSlashedEvent.transaction = event.transaction.hash.toHex();
  transcoderSlashedEvent.timestamp = event.block.timestamp.toI32();
  transcoderSlashedEvent.round = round.id;
  transcoderSlashedEvent.delegate = event.params.transcoder.toHex();
  transcoderSlashedEvent.save();
}

export function transcoderUpdate(event: TranscoderUpdate): void {
  let round = createOrLoadRound(getBlockNum());
  let transcoder = createOrLoadTranscoder(
    event.params.transcoder.toHex(),
    event.block.timestamp.toI32()
  );
  if (transcoder.rewardCut !== event.params.rewardCut) {
    transcoder.rewardCut = event.params.rewardCut;
    transcoder.rewardCutUpdateTimestamp = event.block.timestamp.toI32();
  }
  if (transcoder.feeShare !== event.params.feeShare) {
    transcoder.feeShare = event.params.feeShare;
    transcoder.feeShareUpdateTimestamp = event.block.timestamp.toI32();
  }
  transcoder.save();

  createOrLoadTransactionFromEvent(event);

  let transcoderUpdateEvent = new TranscoderUpdateEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  transcoderUpdateEvent.transaction = event.transaction.hash.toHex();
  transcoderUpdateEvent.timestamp = event.block.timestamp.toI32();
  transcoderUpdateEvent.round = round.id;
  transcoderUpdateEvent.rewardCut = event.params.rewardCut;
  transcoderUpdateEvent.feeShare = event.params.feeShare;
  transcoderUpdateEvent.delegate = event.params.transcoder.toHex();
  transcoderUpdateEvent.save();
}

export function rewardCallerSet(event: RewardCallerSet): void {
  let round = createOrLoadRound(getBlockNum());
  let transcoder = createOrLoadTranscoder(
    event.params.transcoder.toHex(),
    event.block.timestamp.toI32()
  );

  // The zero address unsets the reward caller
  if (event.params.rewardCaller.toHex() == EMPTY_ADDRESS.toHex()) {
    transcoder.rewardCaller = null;
  } else {
    transcoder.rewardCaller = event.params.rewardCaller.toHex();
  }
  transcoder.save();

  createOrLoadTransactionFromEvent(event);

  let rewardCallerSetEvent = new RewardCallerSetEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  rewardCallerSetEvent.transaction = event.transaction.hash.toHex();
  rewardCallerSetEvent.timestamp = event.block.timestamp.toI32();
  rewardCallerSetEvent.round = round.id;
  rewardCallerSetEvent.delegate = event.params.transcoder.toHex();
  rewardCallerSetEvent.rewardCaller = event.params.rewardCaller.toHex();
  rewardCallerSetEvent.save();
}

export function transcoderActivated(event: TranscoderActivated): void {
  let round = createOrLoadRound(getBlockNum());
  let transcoder = createOrLoadTranscoder(
    event.params.transcoder.toHex(),
    event.block.timestamp.toI32()
  );
  let protocol = createOrLoadProtocol();

  transcoder.activationTimestamp = event.block.timestamp.toI32();
  transcoder.lastActiveStakeUpdateRound = event.params.activationRound;
  transcoder.activationRound = event.params.activationRound;
  transcoder.deactivationRound = MAXIMUM_VALUE_UINT256;
  transcoder.save();

  // if transcoder was pending deactivation, remove it from deactivation array
  let pendingDeactivation = protocol.pendingDeactivation;
  if (pendingDeactivation.includes(event.params.transcoder.toHex())) {
    let index = pendingDeactivation.indexOf(event.params.transcoder.toHex());
    pendingDeactivation.splice(index, 1);
    protocol.pendingDeactivation = pendingDeactivation;
  }

  protocol.activeTranscoderCount = protocol.activeTranscoderCount.plus(ONE_BI);

  // Add transcoder to list of transcoders pending activation
  let pendingActivation = protocol.pendingActivation;
  pendingActivation.push(event.params.transcoder.toHex());
  protocol.pendingActivation = pendingActivation;
  protocol.save();

  createOrLoadTransactionFromEvent(event);

  let transcoderActivatedEvent = new TranscoderActivatedEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  transcoderActivatedEvent.transaction = event.transaction.hash.toHex();
  transcoderActivatedEvent.timestamp = event.block.timestamp.toI32();
  transcoderActivatedEvent.round = round.id;
  transcoderActivatedEvent.activationRound = event.params.activationRound;
  transcoderActivatedEvent.delegate = event.params.transcoder.toHex();
  transcoderActivatedEvent.save();
}

export function transcoderDeactivated(event: TranscoderDeactivated): void {
  let transcoder = createOrLoadTranscoder(
    event.params.transcoder.toHex(),
    event.block.timestamp.toI32()
  );
  let round = createOrLoadRound(getBlockNum());
  let protocol = createOrLoadProtocol();

  transcoder.activationTimestamp = 0;
  transcoder.deactivationRound = event.params.deactivationRound;
  transcoder.save();

  // if transcoder was pending activation, remove it from activation array
  let pendingActivation = protocol.pendingActivation;
  if (pendingActivation.includes(event.params.transcoder.toHex())) {
    let index = pendingActivation.indexOf(event.params.transcoder.toHex());
    pendingActivation.splice(index, 1);
    protocol.pendingActivation = pendingActivation;
  }

  protocol.activeTranscoderCount = protocol.activeTranscoderCount.minus(ONE_BI);

  // Add transcoder to list of transcoders pending deactivation
  let pendingDeactivation = protocol.pendingDeactivation;
  pendingDeactivation.push(event.params.transcoder.toHex());
  protocol.pendingDeactivation = pendingDeactivation;
  protocol.save();

  createOrLoadTransactionFromEvent(event);

  let transcoderDeactivatedEvent = new TranscoderDeactivatedEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  transcoderDeactivatedEvent.transaction = event.transaction.hash.toHex();
  transcoderDeactivatedEvent.timestamp = event.block.timestamp.toI32();
  transcoderDeactivatedEvent.round = round.id;
  transcoderDeactivatedEvent.deactivationRound = event.params.deactivationRound;
  transcoderDeactivatedEvent.delegate = event.params.transcoder.toHex();
  transcoderDeactivatedEvent.save();
}

export function earningsClaimed(event: EarningsClaimed): void {
  let round = createOrLoadRound(getBlockNum());
  let delegator = createOrLoadDelegator(
    event.params.delegator.toHex(),
    event.block.timestamp.toI32()
  );
  delegator.lastClaimRound = event.params.endRound.toString();
  delegator.bondedAmount = delegator.bondedAmount.plus(
    convertToDecimal(event.params.rewards)
  );
  delegator.fees = delegator.fees.plus(convertToDecimal(event.params.fees));
  // A self-claim also bonds the orchestrator's commission, which the old
  // shares don't include, so rebase them on the new lastClaimRound. An
  // ordinary claim leaves shares unchanged (rewards grow with the CRF), so
  // skip it there rather than let integer division drift them down.
  if (event.params.delegator.toHex() == event.params.delegate.toHex()) {
    delegator.shares = convertFromDecimal(delegator.bondedAmount)
      .times(PRECISE_PERC_DIVISOR)
      .div(
        latestCumulativeRewardFactor(
          event.params.delegate.toHex(),
          event.params.endRound.toString()
        )
      );
  }
  delegator.save();

  // Reset orchestrator's unclaimed commission when they claim
  if (event.params.delegator.toHex() == event.params.delegate.toHex()) {
    let transcoder = createOrLoadTranscoder(
      event.params.delegator.toHex(),
      event.block.timestamp.toI32()
    );
    transcoder.pendingRewardCommission = ZERO_BI;
    transcoder.pendingFeeCommission = ZERO_BI;
    // activeCumulativeRewards is not cleared, matching the contract: fees
    // later this round still use it, and the next reward() resets it
    transcoder.save();
  }

  // A claim moves lastClaimRound and bondedAmount (and, for a self-claim,
  // shares), so it needs a snapshot of its own when it isn't followed by a
  // bond, unbond or rebond, e.g. claimEarnings() or withdrawFees(). Key it by the
  // claim's end round, which is the round the bonded amount is measured at (the
  // current contract always claims through the current round). Without a
  // delegate nothing was claimed.
  if (event.params.delegate.toHex() != EMPTY_ADDRESS.toHex()) {
    let snapshotId =
      event.params.delegator.toHex() + "-" + event.params.endRound.toString();
    let snapshot = new DelegatorSnapshot(snapshotId);
    snapshot.delegator = event.params.delegator.toHex();
    snapshot.delegate = event.params.delegate.toHex();
    snapshot.bondedAmount = delegator.bondedAmount;
    snapshot.shares = delegator.shares;
    snapshot.round = event.params.endRound.toString();
    snapshot.timestamp = event.block.timestamp.toI32();
    snapshot.save();
  }

  createOrLoadTransactionFromEvent(event);

  let earningsClaimedEvent = new EarningsClaimedEvent(
    makeEventId(event.transaction.hash, event.logIndex)
  );
  earningsClaimedEvent.transaction = event.transaction.hash.toHex();
  earningsClaimedEvent.timestamp = event.block.timestamp.toI32();
  earningsClaimedEvent.round = round.id;
  earningsClaimedEvent.delegate = event.params.delegate.toHex();
  earningsClaimedEvent.delegator = event.params.delegator.toHex();
  earningsClaimedEvent.startRound = event.params.startRound;
  earningsClaimedEvent.endRound = event.params.endRound.toString();
  earningsClaimedEvent.rewardTokens = convertToDecimal(event.params.rewards);
  earningsClaimedEvent.fees = convertToDecimal(event.params.fees);
  earningsClaimedEvent.save();
}
