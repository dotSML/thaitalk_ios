import React, { useEffect, useRef, useState } from 'react';
import { Bell, BellRing, Settings2, X } from 'lucide-react';
import type { LanguageCode, PartnerLanguage } from '../../types/translator';
import type { useWalkieRoom } from '../../hooks/useWalkieRoom';
import { isPartnerOnlineRecently } from '../../utils/walkieLogic';
import { ScreenHeader, SegmentedControl, useSyncedToast } from '../ui';
import { WalkieComposerDock } from './WalkieComposerDock';
import { WalkieMessageFeed } from './WalkieMessageFeed';
import { WalkiePairingScreen } from './WalkiePairingScreen';
import { WalkieShareModal } from './WalkieShareModal';

type WalkieHandle = ReturnType<typeof useWalkieRoom>;

interface WalkieRoomScreenProps {
  walkie: WalkieHandle;
  partnerNonThaiLang: PartnerLanguage;
  showPhonetics: boolean;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedUrl?: string,
    speakerOrigin?: LanguageCode
  ) => void;
  onUnlockAudio?: () => void;
  onBackToFaceToFace: () => void;
}

export const WalkieRoomScreen: React.FC<WalkieRoomScreenProps> = ({
  walkie,
  partnerNonThaiLang,
  showPhonetics,
  onSpeakText,
  onUnlockAudio,
  onBackToFaceToFace,
}) => {
  const [showShareModal, setShowShareModal] = useState(false);
  const [dismissedAlertPrompt, setDismissedAlertPrompt] = useState(false);
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const [presenceNowMs, setPresenceNowMs] = useState(() => Date.now());

  const scrollEndRef = useRef<HTMLDivElement>(null);

  const {
    user,
    authReady,
    uiLocale,
    myLang,
    myName,
    voiceAutoPlay,
    savedRoomCode,
    pendingInviteCode,
    room,
    partnerMember,
    myMember,
    messages,
    isBusy,
    isSending,
    isWalkieListening,
    livePreview,
    isTogglingPush,
    isTestingPush,
    pushSupport,
    notificationPermission,
    errorMessage,
    notifFeedback,
    copy,
    audioLevel,
    isVoiceDetected,
  } = walkie;

  const isThaiUi = uiLocale === 'th';
  const latestMessageId = messages.at(-1)?.id ?? null;
  const partnerSpeaking = partnerMember?.status === 'speaking';

  useEffect(() => {
    if (!user || !room) {
      setShowShareModal(false);
    }
  }, [room, user]);

  const partnerStatus = partnerMember?.status;
  const partnerLastSeenAtMs = partnerMember?.lastSeenAtMs;
  useEffect(() => {
    if (!partnerStatus || partnerStatus === 'offline') return;
    setPresenceNowMs(Date.now());
    const id = window.setInterval(() => setPresenceNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [partnerStatus, partnerLastSeenAtMs]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [latestMessageId, isWalkieListening, livePreview?.translated, partnerSpeaking]);

  useEffect(() => {
    if (!isWalkieListening) {
      setVoiceSeconds(0);
      return;
    }
    setVoiceSeconds(0);
    const id = window.setInterval(() => setVoiceSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [isWalkieListening]);

  useSyncedToast({
    id: 'walkie-error',
    message: !showShareModal ? errorMessage : null,
    tone: 'error',
    dismissAriaLabel: copy.closeBtn,
    thaiText: isThaiUi,
    onDismiss: walkie.dismissError,
  });

  useSyncedToast({
    id: 'walkie-notif-success',
    message:
      !showShareModal && notifFeedback?.kind === 'success'
        ? notifFeedback.message
        : null,
    tone: 'success',
    showIcon: false,
    dismissAriaLabel: copy.closeBtn,
    thaiText: isThaiUi,
    onDismiss: walkie.dismissNotifFeedback,
  });

  if (!user || !room) {
    return (
      <WalkiePairingScreen
        user={user}
        authReady={authReady}
        uiLocale={uiLocale}
        myLang={myLang}
        partnerNonThaiLang={partnerNonThaiLang}
        myName={myName}
        savedRoomCode={savedRoomCode}
        pendingInviteCode={pendingInviteCode}
        isBusy={isBusy}
        copy={copy}
        onChangeUiLocale={walkie.handleChangeUiLocale}
        onChangeMyLang={walkie.handleChangeMyLang}
        onChangeMyName={walkie.setMyName}
        onSignIn={walkie.handleSignIn}
        onCreateRoom={walkie.handleCreateRoom}
        onJoinRoom={walkie.handleJoinRoom}
        onBackToFaceToFace={onBackToFaceToFace}
      />
    );
  }

  const hasPartner = Boolean(room.partnerUid || partnerMember);
  const partnerName =
    partnerMember?.displayName || (uiLocale === 'th' ? 'แฟน' : 'Partner');
  const partnerIsOnline =
    Boolean(partnerMember) &&
    partnerMember?.status !== 'offline' &&
    isPartnerOnlineRecently(partnerMember?.lastSeenAtMs, presenceNowMs);

  const partnerStatusLabel = !hasPartner
    ? copy.partnerWaiting
    : partnerMember?.status === 'speaking'
    ? copy.partnerSpeaking(partnerName)
    : partnerMember?.status === 'translating'
    ? copy.partnerTranslating(partnerName)
    : partnerIsOnline
    ? `${partnerName} · ${copy.partnerOnline}`
    : `${partnerName} · ${copy.partnerOffline}`;

  const partnerStatusDotClass = !hasPartner
    ? 'bg-amber-400'
    : partnerMember?.status === 'speaking' ||
      partnerMember?.status === 'translating'
    ? 'bg-rose-500 animate-pulse'
    : partnerIsOnline
    ? 'bg-emerald-500'
    : 'bg-slate-400';

  const myPushEnabled = Boolean(myMember?.pushEnabled);

  return (
    <main
      aria-label={copy.viewAria}
      data-testid="walkie-room-view"
      className="khuu-app-shell flex flex-col bg-[#F8F9FA] dark:bg-[#0B1117] text-slate-900 dark:text-slate-100 overflow-hidden"
    >
      {/* Crisp Single-Row Opaque Top Bar (clears iOS Dynamic Island cleanly with zero blur) */}
      <ScreenHeader
        onBack={onBackToFaceToFace}
        backAriaLabel={copy.backAria}
        backTestId="walkie-back-f2f"
        titleSlot={
          <div className="min-w-0">
            <h1
              className={`truncate text-sm sm:text-base font-bold text-slate-900 dark:text-white ${
                isThaiUi ? 'thai-text' : 'tracking-tight'
              }`}
            >
              {room.name}
            </h1>
            <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 min-w-0">
              <span
                className={`inline-block h-2 w-2 rounded-full shrink-0 ${partnerStatusDotClass}`}
              />
              <span className={`truncate ${isThaiUi ? 'thai-text' : ''}`}>
                {partnerStatusLabel}
              </span>
              <span aria-hidden="true" className="shrink-0">
                ·
              </span>
              <span className="shrink-0 font-mono text-[11px] font-semibold tracking-wider text-slate-500 dark:text-slate-400">
                #{room.roomCode}
              </span>
            </div>
          </div>
        }
        rightSlot={
          <>
            <SegmentedControl<LanguageCode>
              ariaLabel={copy.yourLanguageLabel}
              size="xs"
              variant="surface"
              value={myLang}
              onChange={(next) => {
                walkie.handleChangeMyLang(next);
                walkie.handleChangeUiLocale(next);
              }}
              options={[
                {
                  value: 'th',
                  label: 'ไทย',
                  thaiText: true,
                  activeClassName: 'bg-teal-600 text-white',
                },
                {
                  value: 'en',
                  label: 'EN',
                  activeClassName: 'bg-blue-600 text-white',
                },
                {
                  value: 'et',
                  label: 'ET',
                  activeClassName: 'bg-blue-600 text-white',
                },
              ]}
            />

            <button
              type="button"
              onClick={() =>
                void (myPushEnabled
                  ? walkie.handleDisablePush()
                  : walkie.handleEnablePush())
              }
              disabled={isTogglingPush}
              aria-pressed={myPushEnabled}
              aria-label={myPushEnabled ? copy.notifActive : copy.notifEnable}
              title={myPushEnabled ? copy.notifActive : copy.notifEnable}
              data-testid="walkie-notif-btn"
              className={`inline-flex items-center justify-center gap-1.5 h-10 w-10 sm:w-auto sm:px-3 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                isThaiUi ? 'thai-text' : ''
              } ${
                myPushEnabled
                  ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                  : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {myPushEnabled ? (
                <BellRing className="w-4 h-4 shrink-0" aria-hidden="true" />
              ) : (
                <Bell className="w-4 h-4 shrink-0" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">
                {myPushEnabled ? copy.notifActive : copy.notifEnable}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setShowShareModal(true)}
              aria-label={copy.roomSettingsTitle}
              data-testid="walkie-settings-btn"
              className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Settings2 className="w-4 h-4" aria-hidden="true" />
            </button>
          </>
        }
      />

      {/* Notification Enable Prompt (subtle single-line prompt when alerts aren't active yet) */}
      {!myPushEnabled &&
        !dismissedAlertPrompt &&
        !showShareModal &&
        pushSupport !== 'unsupported' &&
        notificationPermission !== 'denied' && (
          <div
            data-testid="walkie-notif-prompt"
            className="mx-auto mt-2 w-[calc(100%-1.5rem)] max-w-3xl flex items-center justify-between gap-2 rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/90 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-950 dark:text-amber-100"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Bell className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span className={`truncate ${isThaiUi ? 'thai-text' : ''}`}>
                {pushSupport === 'ios-needs-homescreen'
                  ? copy.notifIosPrompt
                  : copy.notifSetupPrompt}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isTogglingPush}
                onClick={() =>
                  pushSupport === 'ios-needs-homescreen'
                    ? setShowShareModal(true)
                    : void walkie.handleEnablePush()
                }
                data-testid="walkie-notif-prompt-action"
                className={`px-2.5 py-1 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-950 text-[11px] font-bold cursor-pointer disabled:opacity-50 ${
                  isThaiUi ? 'thai-text' : ''
                }`}
              >
                {pushSupport === 'ios-needs-homescreen'
                  ? copy.notifHowBtn
                  : isTogglingPush
                  ? copy.notifEnabling
                  : copy.notifEnableShort}
              </button>
              <button
                type="button"
                onClick={() => setDismissedAlertPrompt(true)}
                aria-label={copy.closeBtn}
                className="p-1 text-amber-700/70 dark:text-amber-300/70 hover:text-amber-950 dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

      <WalkieMessageFeed
        messages={messages}
        mySlot={walkie.mySlot}
        myUid={user.uid}
        myLang={myLang}
        isThaiUi={isThaiUi}
        showPhonetics={showPhonetics}
        hasPartner={hasPartner}
        partnerMember={partnerMember}
        partnerName={partnerName}
        copy={copy}
        scrollEndRef={scrollEndRef}
        onOpenShareModal={() => setShowShareModal(true)}
        onUnlockAudio={onUnlockAudio}
        onSpeakText={onSpeakText}
        onCorrectMessage={walkie.handleCorrectMessage}
      />

      <WalkieComposerDock
        myLang={myLang}
        isThaiUi={isThaiUi}
        isSending={isSending}
        isWalkieListening={isWalkieListening}
        voiceSeconds={voiceSeconds}
        voiceAutoPlay={voiceAutoPlay}
        audioLevel={audioLevel}
        isVoiceDetected={isVoiceDetected}
        livePreview={livePreview}
        copy={copy}
        onUnlockAudio={onUnlockAudio}
        onStartVoice={walkie.startWalkieVoice}
        onFinishVoice={walkie.finishWalkieVoice}
        onCancelVoice={walkie.cancelWalkieVoice}
        onToggleVoiceAutoPlay={walkie.setVoiceAutoPlay}
        onSendText={walkie.handleSendText}
      />

      {/* Share / Permanent Code / Push Notifications Modal */}
      <WalkieShareModal
        open={showShareModal}
        room={room}
        uiLocale={uiLocale}
        copy={copy}
        pushEnabled={myPushEnabled}
        pushSupport={pushSupport}
        notificationPermission={notificationPermission}
        isTogglingPush={isTogglingPush}
        isTestingPush={isTestingPush}
        errorMessage={errorMessage}
        notifFeedback={notifFeedback}
        onEnablePush={walkie.handleEnablePush}
        onDisablePush={walkie.handleDisablePush}
        onSendTestPush={walkie.handleSendTestPush}
        onCycleRoomTone={walkie.handleCycleRoomTone}
        onUpdateRoomName={walkie.handleUpdateRoomName}
        onClearMessages={walkie.handleClearMessages}
        onLeaveRoom={walkie.handleLeaveRoom}
        onSignOut={walkie.handleSignOut}
        onClose={() => setShowShareModal(false)}
      />
    </main>
  );
};
