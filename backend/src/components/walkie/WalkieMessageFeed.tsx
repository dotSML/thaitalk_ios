import React, { useState } from 'react';
import { Check, Loader2, Pencil, Volume2 } from 'lucide-react';
import type { LanguageCode } from '../../types/translator';
import type { WalkieMessage, WalkieRoomMember } from '../../types/walkie';
import type { WalkieCopy } from '../../utils/walkieLocalization';

interface WalkieMessageFeedProps {
  messages: WalkieMessage[];
  mySlot: 'creator' | 'partner' | null;
  myUid: string;
  myLang: LanguageCode;
  isThaiUi: boolean;
  showPhonetics: boolean;
  hasPartner: boolean;
  partnerMember: WalkieRoomMember | null;
  partnerName: string;
  copy: WalkieCopy;
  scrollEndRef: React.RefObject<HTMLDivElement | null>;
  onOpenShareModal: () => void;
  onUnlockAudio?: () => void;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedUrl?: string,
    speakerOrigin?: LanguageCode
  ) => void;
  onCorrectMessage: (msg: WalkieMessage, correctedText: string) => Promise<void>;
}

function formatMsgTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(
    d.getMinutes()
  ).padStart(2, '0')}`;
}

export const WalkieMessageFeed: React.FC<WalkieMessageFeedProps> = ({
  messages,
  mySlot,
  myUid,
  myLang,
  isThaiUi,
  showPhonetics,
  hasPartner,
  partnerMember,
  partnerName,
  copy,
  scrollEndRef,
  onOpenShareModal,
  onUnlockAudio,
  onSpeakText,
  onCorrectMessage,
}) => {
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<string>('');
  const [savingMsgId, setSavingMsgId] = useState<string | null>(null);

  const handleSaveEdit = async (msg: WalkieMessage) => {
    if (savingMsgId) return;
    const clean = editDraft.trim();
    if (!clean || clean === msg.originalText.trim()) {
      setEditingMsgId(null);
      return;
    }
    setSavingMsgId(msg.id);
    try {
      await onCorrectMessage(msg, clean);
    } finally {
      setSavingMsgId(null);
      setEditingMsgId((prev) => (prev === msg.id ? null : prev));
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-3.5 sm:px-5 py-4">
      <div className="mx-auto w-full max-w-3xl min-h-full flex flex-col">
        {messages.length === 0 ? (
          <div className="my-auto flex flex-col items-center justify-center text-center max-w-sm mx-auto px-4 space-y-3 py-8">
            <p
              className={`text-lg font-bold text-slate-800 dark:text-slate-100 ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              {copy.emptyRoomTitle}
            </p>
            <p
              className={`text-sm text-slate-500 dark:text-slate-400 ${
                isThaiUi ? 'thai-text' : 'leading-relaxed'
              }`}
            >
              {hasPartner ? copy.emptyRoomReadySub : copy.emptyRoomWaitingSub}
            </p>
            {!hasPartner && (
              <button
                type="button"
                onClick={onOpenShareModal}
                className={`inline-flex items-center gap-2 min-h-[44px] rounded-2xl bg-blue-600 hover:bg-blue-700 text-white px-5 py-2.5 text-sm font-bold shadow-sm cursor-pointer ${
                  isThaiUi ? 'thai-text' : ''
                }`}
              >
                <span>{copy.invitePartnerBtn}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3 pb-2">
            {messages.map((msg) => {
              const isMine = msg.senderSlot
                ? msg.senderSlot === mySlot
                : msg.senderUid === myUid;
              const isThaiTarget = msg.targetLang === 'th';
              const isThaiOriginal = msg.sourceLang === 'th';
              const isEditing = editingMsgId === msg.id;

              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${
                    isMine ? 'items-end' : 'items-start'
                  }`}
                >
                  <div
                    className={`max-w-[88%] sm:max-w-[75%] rounded-3xl px-4 py-3 shadow-xs border ${
                      isMine
                        ? myLang === 'th'
                          ? 'bg-[#0D9488] text-white border-[#0F766E]/40 rounded-br-lg'
                          : 'bg-[#2563EB] text-white border-[#1D4ED8]/40 rounded-br-lg'
                        : 'bg-white dark:bg-[#15202E] text-slate-900 dark:text-white border-slate-200/90 dark:border-slate-800 rounded-bl-lg'
                    }`}
                  >
                    <p
                      lang={msg.targetLang}
                      className={`text-[18px] sm:text-[20px] font-semibold break-words ${
                        isThaiTarget ? 'thai-text thai-display' : 'leading-snug'
                      }`}
                    >
                      {msg.translatedText}
                    </p>

                    {showPhonetics && msg.phonetic && msg.targetLang === 'th' && (
                      <p
                        className={`mt-1 text-xs italic ${
                          isMine
                            ? 'text-white/80'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {msg.phonetic}
                      </p>
                    )}

                    {isEditing ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveEdit(msg);
                        }}
                        className="mt-2.5 space-y-2"
                      >
                        <input
                          type="text"
                          maxLength={2000}
                          disabled={savingMsgId === msg.id}
                          value={editDraft}
                          onChange={(e) => setEditDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape' && !savingMsgId) {
                              e.stopPropagation();
                              setEditingMsgId(null);
                            }
                          }}
                          placeholder={copy.fixPlaceholder}
                          aria-label={copy.fixPlaceholder}
                          autoFocus
                          className={`w-full rounded-xl bg-white/95 text-slate-900 px-3 py-2 text-base sm:text-sm focus:outline-none disabled:opacity-60 ${
                            isThaiOriginal ? 'thai-text' : ''
                          }`}
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={savingMsgId === msg.id}
                            onClick={() => setEditingMsgId(null)}
                            className={`px-2.5 py-1 rounded-lg bg-black/20 text-xs font-semibold text-white cursor-pointer disabled:opacity-50 ${
                              isThaiUi ? 'thai-text' : ''
                            }`}
                          >
                            {copy.cancelBtn}
                          </button>
                          <button
                            type="submit"
                            disabled={savingMsgId === msg.id || !editDraft.trim()}
                            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white text-xs font-bold text-slate-900 cursor-pointer disabled:opacity-50 ${
                              isThaiUi ? 'thai-text' : ''
                            }`}
                          >
                            {savingMsgId === msg.id ? (
                              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                            ) : (
                              <Check className="w-3 h-3" aria-hidden="true" />
                            )}
                            <span>{copy.saveFixBtn}</span>
                          </button>
                        </div>
                      </form>
                    ) : (
                      <p
                        lang={msg.sourceLang}
                        className={`mt-1.5 pt-1.5 border-t text-xs break-words ${
                          isMine
                            ? 'border-white/20 text-white/85'
                            : 'border-slate-100 dark:border-slate-800 text-slate-500 dark:text-slate-400'
                        } ${isThaiOriginal ? 'thai-text' : 'leading-relaxed'}`}
                      >
                        {msg.originalText}
                      </p>
                    )}

                    <div className="mt-2 flex items-center justify-between gap-3 text-[11px] opacity-85">
                      <span>{formatMsgTime(msg.clientCreatedAtMs)}</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            onUnlockAudio?.();
                            onSpeakText(
                              msg.translatedText,
                              msg.targetLang,
                              false,
                              undefined,
                              msg.sourceLang
                            );
                          }}
                          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold cursor-pointer ${
                            isThaiUi ? 'thai-text' : ''
                          } ${
                            isMine
                              ? 'bg-white/15 hover:bg-white/25 text-white'
                              : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200'
                          }`}
                        >
                          <Volume2 className="w-3 h-3" aria-hidden="true" />
                          <span>{copy.listenBtn}</span>
                        </button>

                        {isMine && !isEditing && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMsgId(msg.id);
                              setEditDraft(msg.originalText);
                            }}
                            className={`inline-flex items-center gap-1 rounded-lg bg-white/15 hover:bg-white/25 px-2 py-1 font-semibold text-white cursor-pointer ${
                              isThaiUi ? 'thai-text' : ''
                            }`}
                          >
                            <Pencil className="w-3 h-3" aria-hidden="true" />
                            <span>{copy.fixBtn}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {partnerMember?.status === 'speaking' && (
          <div role="status" className="flex items-start pt-1">
            <div className="inline-flex items-center gap-2 rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2 text-xs font-semibold text-rose-700 dark:text-rose-200">
              <span className="h-2 w-2 rounded-full bg-rose-500 animate-ping" />
              <span className={isThaiUi ? 'thai-text' : ''}>
                {copy.partnerSpeaking(partnerName)}
              </span>
            </div>
          </div>
        )}

        <div ref={scrollEndRef} />
      </div>
    </div>
  );
};
