import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Bell,
  BellOff,
  Check,
  Copy,
  LogOut,
  Share2,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import type { LanguageCode } from '../../types/translator';
import type { WalkieRoom } from '../../types/walkie';
import { getToneBadgeLabel } from '../../utils/faceToFaceLogic';
import type { WalkieCopy } from '../../utils/walkieLocalization';
import type { PushSupportStatus } from '../../utils/pushNotifications';
import { buildWalkieInviteUrl } from '../../utils/walkieLogic';
import { ModalOverlay } from '../ui';

interface WalkieShareModalProps {
  open: boolean;
  room: WalkieRoom;
  uiLocale: LanguageCode;
  copy: WalkieCopy;
  pushEnabled: boolean;
  pushSupport: PushSupportStatus;
  notificationPermission: NotificationPermission;
  isTogglingPush: boolean;
  isTestingPush: boolean;
  errorMessage?: string | null;
  notifFeedback: { kind: 'success' | 'error'; message: string } | null;
  onEnablePush: () => Promise<void>;
  onDisablePush: () => Promise<void>;
  onSendTestPush: () => Promise<void>;
  onCycleRoomTone: () => Promise<void>;
  onUpdateRoomName: (name: string) => Promise<void>;
  onClearMessages: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onClose: () => void;
}

export const WalkieShareModal: React.FC<WalkieShareModalProps> = ({
  open,
  room,
  uiLocale,
  copy,
  pushEnabled,
  pushSupport,
  notificationPermission,
  isTogglingPush,
  isTestingPush,
  errorMessage,
  notifFeedback,
  onEnablePush,
  onDisablePush,
  onSendTestPush,
  onCycleRoomTone,
  onUpdateRoomName,
  onClearMessages,
  onLeaveRoom,
  onSignOut,
  onClose,
}) => {
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [qrFailed, setQrFailed] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const [roomNameDraft, setRoomNameDraft] = useState(room.name);
  const [confirmClear, setConfirmClear] = useState(false);
  const [isSavingName, setIsSavingName] = useState(false);
  const [isCyclingTone, setIsCyclingTone] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const copiedCodeTimerRef = useRef<number | null>(null);
  const copiedLinkTimerRef = useRef<number | null>(null);
  const confirmClearTimerRef = useRef<number | null>(null);
  const isThaiUi = uiLocale === 'th';

  const inviteUrl =
    typeof window !== 'undefined'
      ? buildWalkieInviteUrl(window.location.origin, room.roomCode)
      : '';

  useEffect(() => {
    setRoomNameDraft(room.name);
  }, [room.name]);

  useEffect(() => {
    if (!open) {
      setConfirmClear(false);
      setCopiedCode(false);
      setCopiedLink(false);
      setClipboardError(null);
      setQrDataUrl('');
      setQrFailed(false);
    }
    return () => {
      if (copiedCodeTimerRef.current !== null) {
        window.clearTimeout(copiedCodeTimerRef.current);
        copiedCodeTimerRef.current = null;
      }
      if (copiedLinkTimerRef.current !== null) {
        window.clearTimeout(copiedLinkTimerRef.current);
        copiedLinkTimerRef.current = null;
      }
      if (confirmClearTimerRef.current !== null) {
        window.clearTimeout(confirmClearTimerRef.current);
        confirmClearTimerRef.current = null;
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open || !inviteUrl) {
      setQrDataUrl('');
      setQrFailed(false);
      return;
    }
    let active = true;
    setQrDataUrl('');
    setQrFailed(false);
    QRCode.toDataURL(inviteUrl, {
      width: 220,
      margin: 2,
      color: {
        dark: '#0f172a',
        light: '#ffffff',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrFailed(true);
      });
    return () => {
      active = false;
    };
  }, [open, inviteUrl]);

  if (!open) return null;

  const copyFailureText =
    uiLocale === 'th'
      ? 'คัดลอกไม่สำเร็จ กรุณาคัดลอกรหัสด้วยตนเอง'
      : uiLocale === 'et'
      ? 'Kopeerimine ebaõnnestus. Kopeeri kood käsitsi.'
      : 'Could not copy automatically. Please copy the code manually.';

  const handleCopyCode = async () => {
    setClipboardError(null);
    try {
      await navigator.clipboard.writeText(room.roomCode);
      setCopiedCode(true);
      if (copiedCodeTimerRef.current !== null) {
        window.clearTimeout(copiedCodeTimerRef.current);
      }
      copiedCodeTimerRef.current = window.setTimeout(() => {
        copiedCodeTimerRef.current = null;
        setCopiedCode(false);
      }, 1800);
    } catch {
      setClipboardError(copyFailureText);
    }
  };

  const handleCopyLink = async () => {
    setClipboardError(null);
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedLink(true);
      if (copiedLinkTimerRef.current !== null) {
        window.clearTimeout(copiedLinkTimerRef.current);
      }
      copiedLinkTimerRef.current = window.setTimeout(() => {
        copiedLinkTimerRef.current = null;
        setCopiedLink(false);
      }, 1800);
    } catch {
      setClipboardError(copyFailureText);
    }
  };

  const handleNativeShare = async () => {
    setClipboardError(null);
    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share({
          title: `Khuu · ${room.name}`,
          text: isThaiUi
            ? `แตะลิงก์เพื่อเชื่อมห้อง Khuu ถาวรของเรา (รหัส: ${room.roomCode})`
            : uiLocale === 'et'
            ? `Puuduta linki, et liituda meie püsiva Khuu ruumiga (Kood: ${room.roomCode})`
            : `Tap to pair our permanent Khuu room (Code: ${room.roomCode})`,
          url: inviteUrl,
        });
        return;
      } catch (err) {
        // User explicitly cancelled the native share sheet -> do not overwrite clipboard
        const isAbort =
          err instanceof DOMException
            ? err.name === 'AbortError'
            : err instanceof Error && err.name === 'AbortError';
        if (isAbort) return;
      }
    }
    await handleCopyLink();
  };

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingName) return;
    const clean = roomNameDraft.trim();
    if (!clean || clean === room.name) return;
    setIsSavingName(true);
    try {
      await onUpdateRoomName(clean);
    } finally {
      setIsSavingName(false);
    }
  };

  const handleCycleToneClick = async () => {
    if (isCyclingTone) return;
    setIsCyclingTone(true);
    try {
      await onCycleRoomTone();
    } finally {
      setIsCyclingTone(false);
    }
  };

  const handleClearClick = async () => {
    if (isClearing) return;
    if (!confirmClear) {
      setConfirmClear(true);
      if (confirmClearTimerRef.current !== null) {
        window.clearTimeout(confirmClearTimerRef.current);
      }
      confirmClearTimerRef.current = window.setTimeout(() => {
        confirmClearTimerRef.current = null;
        setConfirmClear(false);
      }, 3500);
      return;
    }
    if (confirmClearTimerRef.current !== null) {
      window.clearTimeout(confirmClearTimerRef.current);
      confirmClearTimerRef.current = null;
    }
    setConfirmClear(false);
    setIsClearing(true);
    try {
      await onClearMessages();
    } finally {
      setIsClearing(false);
    }
  };

  const toneBadge = getToneBadgeLabel(room.tone);
  const toneText =
    uiLocale === 'th'
      ? toneBadge.th
      : uiLocale === 'et'
      ? toneBadge.et
      : toneBadge.en;

  return (
    <ModalOverlay
      open={open}
      onClose={onClose}
      ariaLabel={copy.roomSettingsTitle}
      variant="sheet"
      panelClassName="p-5 pb-[max(1.5rem,env(safe-area-inset-bottom,0px))] space-y-4"
    >
        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <h2
            className={`text-base font-bold text-slate-900 dark:text-white ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {copy.roomSettingsTitle}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.closeBtn}
            className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Permanent Room Code + QR */}
        <div className="rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-900/60 p-4 text-center space-y-3">
          <p
            className={`text-xs font-semibold text-slate-500 dark:text-slate-400 ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {copy.roomCodeLabel}
          </p>
          <p
            data-testid="walkie-modal-room-code"
            className="font-mono text-3xl font-extrabold tracking-[0.22em] text-slate-900 dark:text-white"
          >
            {room.roomCode}
          </p>

          {qrDataUrl ? (
            <div className="mx-auto inline-block rounded-2xl bg-white p-2.5 shadow-sm border border-slate-200">
              <img
                src={qrDataUrl}
                alt={
                  isThaiUi
                    ? `คิวอาร์โค้ดสำหรับห้อง ${room.roomCode}`
                    : uiLocale === 'et'
                    ? `QR-kood ruumile ${room.roomCode}`
                    : `QR code for room ${room.roomCode}`
                }
                className="h-40 w-40 rounded-lg"
              />
            </div>
          ) : qrFailed ? (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {isThaiUi
                ? 'ไม่สามารถสร้างคิวอาร์โค้ดได้ กรุณาแชร์รหัสห้องด้านบน'
                : uiLocale === 'et'
                ? 'QR-koodi ei saanud luua. Jaga ülalolevat ruumikoodi.'
                : 'QR code unavailable. Share the room code above.'}
            </p>
          ) : null}

          <p
            className={`text-xs text-slate-500 dark:text-slate-400 leading-relaxed ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {copy.scanOnceHint}
          </p>

          <div className="grid grid-cols-2 gap-2 pt-1">
            <button
              type="button"
              onClick={() => void handleCopyCode()}
              className={`min-h-[42px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              {copiedCode ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
              ) : (
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{copiedCode ? copy.copied : copy.copyCode}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleNativeShare()}
              className={`min-h-[42px] inline-flex items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-3 text-xs font-semibold text-white cursor-pointer ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              {copiedLink ? (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Share2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{copiedLink ? copy.copied : copy.shareLink}</span>
            </button>
          </div>
        </div>

        {/* Push Notifications */}
        <div className="rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/50 p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {pushEnabled ? (
                <Bell className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              ) : (
                <BellOff className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
              )}
              <span
                className={`text-xs font-bold text-slate-900 dark:text-white truncate ${
                  isThaiUi ? 'thai-text' : ''
                }`}
              >
                {copy.notifTitle}
              </span>
            </div>

            {pushSupport === 'supported' && (
              <button
                type="button"
                disabled={isTogglingPush}
                onClick={() =>
                  void (pushEnabled ? onDisablePush() : onEnablePush())
                }
                className={`shrink-0 min-h-[34px] px-3 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                  isThaiUi ? 'thai-text' : ''
                } ${
                  pushEnabled
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800'
                    : 'bg-slate-900 dark:bg-white text-white dark:text-slate-950'
                }`}
              >
                {isTogglingPush
                  ? copy.notifEnabling
                  : pushEnabled
                  ? copy.notifActive
                  : copy.notifEnable}
              </button>
            )}
          </div>

          <p
            className={`text-xs text-slate-600 dark:text-slate-400 leading-relaxed ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {copy.notifDesc}
          </p>

          {pushSupport === 'ios-needs-homescreen' && (
            <div className="flex items-start gap-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 px-3 py-2.5 text-xs text-amber-900 dark:text-amber-200">
              <Smartphone className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span className={isThaiUi ? 'thai-text leading-relaxed' : 'leading-relaxed'}>
                {copy.notifIosTip}
              </span>
            </div>
          )}

          {notificationPermission === 'denied' && pushSupport === 'supported' && (
            <p
              className={`text-xs font-medium text-rose-600 dark:text-rose-400 ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              {copy.notifDeniedHelp}
            </p>
          )}

          {pushEnabled && pushSupport === 'supported' && (
            <div className="pt-0.5">
              <button
                type="button"
                disabled={isTestingPush || isTogglingPush}
                onClick={() => void onSendTestPush()}
                data-testid="walkie-send-test-push"
                className={`w-full min-h-[36px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 ${
                  isThaiUi ? 'thai-text' : ''
                }`}
              >
                {isTestingPush ? copy.notifTesting : copy.notifTestBtn}
              </button>
            </div>
          )}

          {notifFeedback && (
            <p
              role="status"
              data-testid="walkie-modal-notif-feedback"
              className={`text-xs font-medium ${
                isThaiUi ? 'thai-text' : ''
              } ${
                notifFeedback.kind === 'success'
                  ? 'text-emerald-700 dark:text-emerald-300'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {notifFeedback.message}
            </p>
          )}
        </div>

        {/* Room Tone & Room Name */}
        <div className="flex items-center justify-between gap-3 py-1">
          <span
            className={`text-xs font-semibold text-slate-500 dark:text-slate-400 ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {uiLocale === 'th'
              ? 'โทนภาษาในห้อง'
              : uiLocale === 'et'
              ? 'Tooni stiil'
              : 'Translation tone'}
          </span>
          <button
            type="button"
            disabled={isCyclingTone}
            onClick={() => void handleCycleToneClick()}
            className={`inline-flex items-center gap-1.5 min-h-[38px] px-3 rounded-xl border text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
              isThaiUi ? 'thai-text' : ''
            } ${
              room.tone === 'couple'
                ? 'border-rose-200 dark:border-rose-800/70 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200'
                : room.tone === 'polite'
                ? 'border-teal-200 dark:border-teal-800/70 bg-teal-50 dark:bg-teal-950/40 text-teal-800 dark:text-teal-200'
                : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{toneText}</span>
          </button>
        </div>

        {/* Room Name */}
        <form onSubmit={handleSaveName} className="space-y-1.5">
          <label
            htmlFor="walkie-room-name-input"
            className={`block text-xs font-semibold text-slate-500 dark:text-slate-400 ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {copy.roomNameLabel}
          </label>
          <div className="flex gap-2">
            <input
              id="walkie-room-name-input"
              type="text"
              maxLength={60}
              value={roomNameDraft}
              onChange={(e) => setRoomNameDraft(e.target.value)}
              className={`flex-1 min-w-0 min-h-[42px] rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 text-base sm:text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                isThaiUi ? 'thai-text' : ''
              }`}
            />
            <button
              type="submit"
              disabled={isSavingName || !roomNameDraft.trim() || roomNameDraft.trim() === room.name}
              className={`min-h-[42px] px-4 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-950 text-xs font-bold disabled:opacity-40 cursor-pointer ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              {copy.saveName}
            </button>
          </div>
        </form>

        {/* Inline Modal Errors (clipboard / clear room / save name / tone) */}
        {(clipboardError || (errorMessage && errorMessage !== notifFeedback?.message)) && (
          <p
            role="alert"
            className={`text-xs font-medium text-rose-600 dark:text-rose-400 ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {clipboardError || errorMessage}
          </p>
        )}

        {/* Footer Actions */}
        <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
          <button
            type="button"
            disabled={isClearing}
            onClick={() => void handleClearClick()}
            className={`w-full min-h-[42px] inline-flex items-center justify-center gap-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
              isThaiUi ? 'thai-text' : ''
            } ${
              confirmClear
                ? 'border-rose-300 bg-rose-600 text-white'
                : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>
              {confirmClear ? copy.clearMessagesConfirm : copy.clearMessagesBtn}
            </span>
          </button>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                void onLeaveRoom().catch(() => {});
              }}
              className={`min-h-[42px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              {copy.switchRoomBtn}
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                void onSignOut().catch(() => {});
              }}
              className={`min-h-[42px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 px-3 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-950/60 cursor-pointer ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{copy.signOutBtn}</span>
            </button>
          </div>
        </div>
      </ModalOverlay>
  );
};
