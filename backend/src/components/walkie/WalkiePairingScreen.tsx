import React, { useEffect, useState } from 'react';
import { ArrowRight, KeyRound, Loader2, Plus, Radio } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { LanguageCode, PartnerLanguage } from '../../types/translator';
import type { WalkieCopy } from '../../utils/walkieLocalization';
import { isValidRoomCode, normalizeRoomCode } from '../../utils/walkieLogic';
import { ScreenHeader, SegmentedControl } from '../ui';

interface WalkiePairingScreenProps {
  user: User | null;
  authReady: boolean;
  uiLocale: LanguageCode;
  myLang: LanguageCode;
  partnerNonThaiLang: PartnerLanguage;
  myName: string;
  savedRoomCode: string | null;
  pendingInviteCode: string | null;
  isBusy: boolean;
  copy: WalkieCopy;
  onChangeUiLocale: (locale: LanguageCode) => void;
  onChangeMyLang: (lang: LanguageCode) => void;
  onChangeMyName: (name: string) => void;
  onSignIn: () => Promise<void>;
  onCreateRoom: () => Promise<void>;
  onJoinRoom: (code: string) => Promise<void>;
  onBackToFaceToFace: () => void;
}

export const WalkiePairingScreen: React.FC<WalkiePairingScreenProps> = ({
  user,
  authReady,
  uiLocale,
  myLang,
  partnerNonThaiLang: _partnerNonThaiLang,
  myName,
  savedRoomCode,
  pendingInviteCode,
  isBusy,
  copy,
  onChangeUiLocale,
  onChangeMyLang,
  onChangeMyName,
  onSignIn,
  onCreateRoom,
  onJoinRoom,
  onBackToFaceToFace,
}) => {
  const [codeInput, setCodeInput] = useState<string>(pendingInviteCode || '');
  const isThaiUi = uiLocale === 'th';
  const normalizedCode = normalizeRoomCode(codeInput);

  useEffect(() => {
    if (pendingInviteCode) {
      setCodeInput(pendingInviteCode);
    }
  }, [pendingInviteCode]);

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isBusy || !isValidRoomCode(normalizedCode)) return;
    await onJoinRoom(normalizedCode);
  };

  return (
    <main
      aria-label={copy.viewAria}
      data-testid="walkie-talkie-view"
      className="khuu-app-shell flex flex-col bg-[#F8F9FA] dark:bg-[#0B1117] text-slate-900 dark:text-slate-100 overflow-hidden"
    >
      {/* Solid Opaque Top Bar (zero iOS status-bar blur) */}
      <ScreenHeader
        onBack={onBackToFaceToFace}
        backAriaLabel={copy.backAria}
        backLabel={copy.backToF2f}
        backTestId="walkie-back-f2f"
        backThaiText={isThaiUi}
        className="px-4 sm:px-6"
        rightSlot={
          <SegmentedControl<LanguageCode>
            ariaLabel={copy.yourLanguageLabel}
            size="sm"
            variant="surface"
            value={uiLocale}
            onChange={(next) => {
              onChangeUiLocale(next);
              onChangeMyLang(next);
            }}
            options={[
              {
                value: 'en',
                label: 'EN',
                testId: 'walkie-locale-en',
                activeClassName: 'bg-blue-600 text-white',
              },
              {
                value: 'et',
                label: 'ET',
                testId: 'walkie-locale-et',
                activeClassName: 'bg-blue-600 text-white',
              },
              {
                value: 'th',
                label: 'ไทย',
                testId: 'walkie-locale-th',
                thaiText: true,
                activeClassName: 'bg-teal-600 text-white',
              },
            ]}
          />
        }
      />

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6 sm:py-8 pb-[max(1.5rem,env(safe-area-inset-bottom,0px))]">
        <div
          className={`mx-auto w-full ${
            user ? 'max-w-2xl' : 'max-w-md'
          } space-y-6 my-auto`}
        >
          {/* Hero Header */}
          <div className="text-center space-y-2 max-w-lg mx-auto">
            <div className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-900 dark:bg-white text-white dark:text-slate-950">
              <Radio className="w-6 h-6" aria-hidden="true" />
            </div>
            <h1
              className={`text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white ${
                isThaiUi ? 'thai-text thai-display' : 'tracking-tight text-balance'
              }`}
            >
              {user ? copy.pairingTitle : copy.signInTitle}
            </h1>
            <p
              className={`text-sm text-slate-600 dark:text-slate-400 ${
                isThaiUi ? 'thai-text' : 'leading-relaxed'
              }`}
            >
              {user ? copy.pairingSubtitle : copy.signInBody}
            </p>
          </div>

          {!authReady ? (
            <div
              role="status"
              aria-label={copy.signingIn}
              className="flex items-center justify-center py-12"
            >
              <Loader2 className="w-6 h-6 animate-spin text-slate-400" aria-hidden="true" />
            </div>
          ) : !user ? (
            /* Sign-In Card */
            <div className="rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111923] p-6 space-y-5">
              {pendingInviteCode && (
                <div className="pb-4 border-b border-slate-100 dark:border-slate-800 text-center">
                  <p
                    className={`text-xs font-semibold text-teal-700 dark:text-teal-300 ${
                      isThaiUi ? 'thai-text' : ''
                    }`}
                  >
                    {copy.roomCodeLabel}
                  </p>
                  <p className="mt-1 font-mono text-2xl font-bold tracking-[0.2em] text-slate-900 dark:text-white">
                    {pendingInviteCode}
                  </p>
                </div>
              )}

              <div className="space-y-3 text-sm text-slate-600 dark:text-slate-300">
                <p className={isThaiUi ? 'thai-text' : 'leading-relaxed'}>
                  {copy.scanOnceHint}
                </p>
                <p
                  className={`text-xs text-slate-500 dark:text-slate-400 ${
                    isThaiUi ? 'thai-text' : 'leading-relaxed'
                  }`}
                >
                  {copy.notifDesc}
                </p>
              </div>

              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onSignIn()}
                data-testid="walkie-google-signin"
                className={`w-full min-h-[52px] inline-flex items-center justify-center gap-2.5 rounded-2xl bg-slate-900 dark:bg-white text-white dark:text-slate-950 px-5 py-3.5 text-sm font-bold hover:opacity-95 active:scale-[0.99] transition-all cursor-pointer disabled:opacity-60 ${
                  isThaiUi ? 'thai-text' : ''
                }`}
              >
                {isBusy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>{copy.signingIn}</span>
                  </>
                ) : (
                  <>
                    <span>{copy.signInButton}</span>
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </>
                )}
              </button>
            </div>
          ) : (
            /* Signed-In Pairing Options */
            <div className="space-y-4">
              {savedRoomCode && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void onJoinRoom(savedRoomCode)}
                  data-testid="walkie-rejoin-saved"
                  className={`w-full min-h-[52px] inline-flex items-center justify-center gap-2 rounded-2xl bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 text-white px-5 py-3.5 text-sm font-bold transition-colors cursor-pointer disabled:opacity-60 ${
                    isThaiUi ? 'thai-text' : ''
                  }`}
                >
                  <Radio className="w-4 h-4" aria-hidden="true" />
                  <span>{copy.rejoinSavedBtn(savedRoomCode)}</span>
                </button>
              )}

              {/* Unified Setup & Pairing Surface */}
              <div className="rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111923] divide-y divide-slate-100 dark:divide-slate-800">
                {/* This Phone's Language & Name */}
                <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <span
                      className={`block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-2 ${
                        isThaiUi ? 'thai-text' : ''
                      }`}
                    >
                      {copy.yourLanguageLabel}
                    </span>
                    <div
                      role="group"
                      aria-label={copy.yourLanguageLabel}
                      className="grid grid-cols-3 gap-1.5"
                    >
                      {(['th', 'en', 'et'] as LanguageCode[]).map((code) => {
                        const active = myLang === code;
                        const label =
                          code === 'th'
                            ? copy.myLangThai
                            : code === 'et'
                            ? copy.myLangEstonian
                            : copy.myLangEnglish;
                        return (
                          <button
                            key={code}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              onChangeMyLang(code);
                              onChangeUiLocale(code);
                            }}
                            className={`min-h-[44px] rounded-xl border text-xs font-bold transition-colors cursor-pointer ${
                              code === 'th' ? 'thai-text' : ''
                            } ${
                              active
                                ? code === 'th'
                                  ? 'border-teal-600 bg-teal-600 text-white'
                                  : 'border-blue-600 bg-blue-600 text-white'
                                : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="walkie-display-name"
                      className={`block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-2 ${
                        isThaiUi ? 'thai-text' : ''
                      }`}
                    >
                      {copy.yourNameLabel}
                    </label>
                    <input
                      id="walkie-display-name"
                      type="text"
                      maxLength={50}
                      value={myName}
                      onChange={(e) => onChangeMyName(e.target.value)}
                      placeholder={copy.yourNamePlaceholder}
                      className={`w-full min-h-[44px] rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3.5 text-base font-medium text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                        isThaiUi ? 'thai-text' : ''
                      }`}
                    />
                  </div>
                </div>

                {/* Create or Join Actions */}
                <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-5 md:divide-x md:divide-slate-100 dark:md:divide-slate-800">
                  {/* Join Partner's Room */}
                  <form onSubmit={handleJoinSubmit} className="space-y-3">
                    <div className="flex items-center gap-2">
                      <KeyRound
                        className="w-4 h-4 text-blue-600 dark:text-blue-400"
                        aria-hidden="true"
                      />
                      <h2
                        className={`text-sm font-bold text-slate-900 dark:text-white ${
                          isThaiUi ? 'thai-text' : ''
                        }`}
                      >
                        {copy.joinRoomTitle}
                      </h2>
                    </div>
                    <p
                      className={`text-xs text-slate-500 dark:text-slate-400 ${
                        isThaiUi ? 'thai-text' : ''
                      }`}
                    >
                      {copy.joinRoomDesc}
                    </p>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        inputMode="text"
                        autoCapitalize="characters"
                        maxLength={8}
                        value={codeInput}
                        onChange={(e) =>
                          setCodeInput(normalizeRoomCode(e.target.value))
                        }
                        placeholder={copy.roomCodePlaceholder}
                        aria-label={copy.roomCodeLabel}
                        data-testid="walkie-join-code-input"
                        className="flex-1 min-w-0 min-h-[46px] rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3.5 font-mono text-base font-bold uppercase tracking-[0.18em] text-slate-900 dark:text-white placeholder:font-sans placeholder:tracking-normal placeholder:text-xs placeholder:font-normal placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                      <button
                        type="submit"
                        disabled={isBusy || !isValidRoomCode(normalizedCode)}
                        data-testid="walkie-join-room-btn"
                        className={`shrink-0 min-h-[46px] px-4 rounded-xl bg-blue-600 text-white text-xs sm:text-sm font-bold hover:bg-blue-700 transition-colors cursor-pointer disabled:opacity-45 ${
                          isThaiUi ? 'thai-text' : ''
                        }`}
                      >
                        {isBusy ? copy.joiningRoom : copy.joinRoomBtn}
                      </button>
                    </div>
                  </form>

                  {/* Create Permanent Room */}
                  <div className="space-y-3 md:pl-5 pt-4 md:pt-0 border-t md:border-t-0 border-slate-100 dark:border-slate-800">
                    <div className="flex items-center gap-2">
                      <Plus
                        className="w-4 h-4 text-teal-600 dark:text-teal-400"
                        aria-hidden="true"
                      />
                      <h2
                        className={`text-sm font-bold text-slate-900 dark:text-white ${
                          isThaiUi ? 'thai-text' : ''
                        }`}
                      >
                        {copy.createRoomTitle}
                      </h2>
                    </div>
                    <p
                      className={`text-xs text-slate-500 dark:text-slate-400 ${
                        isThaiUi ? 'thai-text' : ''
                      }`}
                    >
                      {copy.createRoomDesc}
                    </p>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onCreateRoom()}
                      data-testid="walkie-create-room-btn"
                      className={`w-full min-h-[46px] inline-flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-3 text-sm font-bold transition-colors cursor-pointer disabled:opacity-60 ${
                        isThaiUi ? 'thai-text' : ''
                      }`}
                    >
                      {isBusy ? (
                        <>
                          <Loader2
                            className="w-4 h-4 animate-spin"
                            aria-hidden="true"
                          />
                          <span>{copy.creatingRoom}</span>
                        </>
                      ) : (
                        <>
                          <Plus className="w-4 h-4" aria-hidden="true" />
                          <span>{copy.createRoomBtn}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </main>
  );
};
