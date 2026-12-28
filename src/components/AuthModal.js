import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import Text from './Text';
import { Ionicons } from '@expo/vector-icons';
import { useAppContext } from '../context/AppContext';
import { useT } from '../i18n/useT';
import { useThemeColors } from '../theme/useThemeColors';
import { toEnglishDigits } from '../utils/digits';
import PhoneInput, { DEFAULT_COUNTRY, isValidPhone, toE164 } from './PhoneInput';
import PasswordInput from './PasswordInput';
import { pressedStyle } from '../theme/press';
import { reportError } from '../lib/crashReporting';

// Codes are 6 digits everywhere Supabase's phone provider is concerned.
const OTP_LENGTH = 6;
// Six dots rather than the words "Verification code". The code field is 22pt
// bold with letterSpacing 6 so the digits land in an even row, and iOS applies
// that same tracking to placeholder text — the label came out spaced apart and
// clipped mid-word. The hint line directly above already says what to type, so
// the placeholder only has to show the shape of what goes in.
const OTP_PLACEHOLDER = '·'.repeat(OTP_LENGTH);
// Every resend is an SMS we pay for, so this is a billing control
// as much as a UX one: long enough that nobody taps it out of impatience while
// a message is still in flight, short enough that someone whose code genuinely
// never arrived isn't stuck. Supabase enforces its own minimum interval per
// number on top of this — the countdown only stops the request being made, it
// doesn't decide whether a code goes out.
const RESEND_COOLDOWN_SECONDS = 180;

// Three flows, and the two that involve a code have a second screen. Keeping
// them in one enum rather than a pile of booleans is what makes the "which
// fields am I showing" question below answerable at a glance.
const STEPS = {
  SIGN_IN: 'signIn',
  SIGN_UP: 'signUp',
  SIGN_UP_CODE: 'signUpCode',
  // Recovering an account whose auth row exists but whose profile doesn't.
  COMPLETE_PROFILE: 'completeProfile',
  RESET_PHONE: 'resetPhone',
  RESET_CODE: 'resetCode',
};

export default function AuthModal() {
  const {
    authModalVisible,
    closeAuthModal,
    signUp,
    verifySignUpOtp,
    signIn,
    completeMissingProfile,
    sendPasswordResetCode,
    resetPasswordWithOtp,
    language,
  } = useAppContext();
  const isRTL = language === 'ar';
  const t = useT();
  const colors = useThemeColors();

  const [step, setStep] = useState(STEPS.SIGN_IN);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [country, setCountry] = useState(DEFAULT_COUNTRY);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  // Carried from the failed sign-in so the recovery step knows which account
  // it's completing.
  const [incomplete, setIncomplete] = useState(null);
  // Set once a reset code has been redeemed but the reset didn't finish. The
  // code is single-use, so a retry has to skip it. Tied to the phone number it
  // was redeemed for.
  const [redeemedReset, setRedeemedReset] = useState(null);

  const onCodeStep = step === STEPS.SIGN_UP_CODE || step === STEPS.RESET_CODE;

  // One interval for the resend countdown, cleared on unmount and whenever it
  // reaches zero — a stray timer here would keep firing setState against an
  // unmounted modal every time the user closed it mid-countdown.
  const cooldownRef = useRef(null);
  useEffect(() => {
    if (cooldown <= 0) return undefined;
    cooldownRef.current = setTimeout(() => setCooldown((n) => n - 1), 1000);
    return () => clearTimeout(cooldownRef.current);
  }, [cooldown]);

  const resetFields = () => {
    setName('');
    setPhone('');
    setCountry(DEFAULT_COUNTRY);
    setPassword('');
    setConfirmPassword('');
    setCode('');
    setCooldown(0);
    setRedeemedReset(null);
  };

  const handleClose = () => {
    // Closing while a request is in flight would abandon the flow halfway.
    if (submitting) return;
    resetFields();
    setStep(STEPS.SIGN_IN);
    closeAuthModal();
  };

  const goToStep = (next) => {
    setCode('');
    setRedeemedReset(null);
    setStep(next);
  };

  // Real numbering-plan validation for whichever country is selected, not a
  // digit count — see isValidPhone. Libya is the default, but someone whose
  // phone is on a foreign number has to be able to sign up too.
  const phoneOk = isValidPhone(country, phone.trim());
  const passwordOk = password.length >= 6 && confirmPassword === password;
  // Only once they've actually typed something in the confirm field —
  // flagging a mismatch against an empty box is just nagging.
  const mismatch = confirmPassword.length > 0 && confirmPassword !== password;
  const codeOk = code.length === OTP_LENGTH;

  const canSubmit = {
    [STEPS.SIGN_IN]: phoneOk && password.length > 0,
    [STEPS.SIGN_UP]: name.trim().length > 0 && phoneOk && passwordOk,
    [STEPS.SIGN_UP_CODE]: codeOk,
    [STEPS.RESET_PHONE]: phoneOk,
    [STEPS.RESET_CODE]: codeOk && passwordOk,
    [STEPS.COMPLETE_PROFILE]: name.trim().length > 0,
  }[step];

  // Supabase's own error messages are English-only — map the ones a user can
  // actually provoke to localized text. Anything unrecognised gets the generic
  // message, never the raw text: a failing SMS hook comes back wrapped in a
  // long technical message (status codes, sometimes a whole response body),
  // and a tester saw one fill the screen on "Create account". The raw error
  // still reaches Sentry from fail() below, which is where it's useful.
  const friendlyError = (error) => {
    const message = error?.message ?? '';
    if (message.includes('Invalid login credentials')) return t('authErrorInvalidCredentials');
    if (message.includes('already registered') || message.includes('already exists')) {
      return t('authErrorAccountExists');
    }
    // What Supabase returns for signInWithOtp on a number that has no account
    // and shouldCreateUser: false — i.e. "forgot password" for a number that
    // never signed up.
    if (message.includes('Signups not allowed for otp')) return t('authErrorNoAccountForPhone');
    if (message.includes('Phone logins are disabled')) return t('authErrorPhoneAuthDisabled');
    if (message.includes('Token has expired') || message.includes('Invalid token')) {
      return t('authErrorInvalidCode');
    }
    if (message.includes('For security purposes') || message.includes('rate limit')) {
      return t('authErrorRateLimit');
    }
    // Leaked-password protection (Authentication → Password security) checks
    // the chosen password against HaveIBeenPwned and rejects a match. Without
    // this branch an Arabic user gets Supabase's English sentence verbatim.
    if (
      error?.code === 'weak_password' ||
      message.includes('known to be weak') ||
      message.includes('pwned')
    ) {
      return t('authErrorWeakPassword');
    }
    if (
      error?.code === 'same_password' ||
      message.includes('should be different from the old password')
    ) {
      return t('authErrorSamePassword');
    }
    if (message === 'NO_PROFILE') return t('authErrorNoProfile');
    // The Send SMS hook (send-sms-otp → Resala) failing, timing out or being
    // misconfigured: sign-up and "forgot password" both stop at sending the code.
    // The last three alternatives are send-sms-otp's own messages.
    if (
      /sms|hook|provider|Error sending|send the verification code|Verification is not configured|Malformed verification request/i.test(
        message
      )
    ) {
      return t('authErrorSmsFailed');
    }
    if (/network request failed|fetch|timeout|timed out/i.test(message)) return t('errorNetworkMessage');
    return t('authErrorGeneric');
  };

  const fail = (error) => {
    console.warn('Auth failed', error);
    // No message here: free text can carry personal data, and the exception
    // itself is already captured.
    reportError(error, { where: 'AuthModal', step, code: error?.code, status: error?.status });
    Alert.alert(t('authErrorTitle'), friendlyError(error));
  };

  const sendResetCode = async () => {
    await sendPasswordResetCode(toE164(country, phone));
    setCooldown(RESEND_COOLDOWN_SECONDS);
  };

  const handleSubmit = async () => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    try {
      if (step === STEPS.SIGN_IN) {
        await signIn({ phone: toE164(country, phone), password });
        resetFields();
      } else if (step === STEPS.COMPLETE_PROFILE) {
        await completeMissingProfile({ ...incomplete, name: name.trim() });
        setIncomplete(null);
        resetFields();
      } else if (step === STEPS.SIGN_UP) {
        const { verified } = await signUp({
          name: name.trim(),
          phone: toE164(country, phone),
          password,
        });
        if (verified) {
          resetFields();
        } else {
          setCooldown(RESEND_COOLDOWN_SECONDS);
          goToStep(STEPS.SIGN_UP_CODE);
        }
      } else if (step === STEPS.SIGN_UP_CODE) {
        await verifySignUpOtp({ phone: toE164(country, phone), token: code, name: name.trim() });
        resetFields();
      } else if (step === STEPS.RESET_PHONE) {
        await sendResetCode();
        goToStep(STEPS.RESET_CODE);
      } else if (step === STEPS.RESET_CODE) {
        const fullPhone = toE164(country, phone);
        const redeemed = redeemedReset?.phone === fullPhone ? redeemedReset : null;
        try {
          await resetPasswordWithOtp({
            phone: fullPhone,
            token: code,
            newPassword: password,
            verifiedUid: redeemed?.uid,
            passwordSaved: redeemed?.savedPassword === password,
          });
        } catch (error) {
          if (error?.otpVerified) {
            setRedeemedReset({
              phone: fullPhone,
              uid: error.uid,
              savedPassword: error.passwordSaved ? password : redeemed?.savedPassword,
            });
          }
          throw error;
        }
        resetFields();
      }
    } catch (error) {
      // Not a failure the user can do anything about by retrying — the
      // account is real and the password was right, it just has no profile.
      // Ask for a name and finish it instead of showing an error.
      if (error?.message === 'PROFILE_INCOMPLETE') {
        setIncomplete({ uid: error.uid, phone: error.phone });
        setName('');
        goToStep(STEPS.COMPLETE_PROFILE);
        return;
      }
      fail(error);
      // Cleared the instant the error happens rather than on a later focus
      // event — that timing was the old "sometimes clears, sometimes doesn't"
      // flakiness, since it depended on whether the field regained focus.
      if (step === STEPS.SIGN_IN) setPassword('');
      // A redeemed reset code stays in its field: the button needs it filled.
      if (onCodeStep && !error?.otpVerified) setCode('');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (cooldown > 0 || submitting) return;
    setSubmitting(true);
    try {
      if (step === STEPS.SIGN_UP_CODE) {
        // Re-running signUp with the same number and password re-sends the
        // code for the still-unconfirmed account rather than creating a
        // second one — Supabase treats it as a resend.
        await signUp({ name: name.trim(), phone: toE164(country, phone), password });
      } else {
        await sendPasswordResetCode(toE164(country, phone));
      }
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setCode('');
      setRedeemedReset(null);
    } catch (error) {
      fail(error);
    } finally {
      setSubmitting(false);
    }
  };

  const titles = {
    [STEPS.SIGN_IN]: null,
    [STEPS.SIGN_UP]: null,
    [STEPS.SIGN_UP_CODE]: t('authVerifyTitle'),
    [STEPS.RESET_PHONE]: t('forgotPasswordTitle'),
    [STEPS.RESET_CODE]: t('forgotPasswordTitle'),
    [STEPS.COMPLETE_PROFILE]: t('completeProfileTitle'),
  };

  const submitLabel = {
    [STEPS.SIGN_IN]: t('authContinue'),
    [STEPS.SIGN_UP]: t('authSendCode'),
    [STEPS.SIGN_UP_CODE]: t('authVerifyButton'),
    [STEPS.RESET_PHONE]: t('authSendCode'),
    [STEPS.RESET_CODE]: t('authSavePassword'),
    [STEPS.COMPLETE_PROFILE]: t('authContinue'),
  }[step];

  const showTabs = step === STEPS.SIGN_IN || step === STEPS.SIGN_UP;

  return (
    <Modal
      visible={authModalVisible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <Pressable style={[styles.backdrop, { backgroundColor: colors.backdrop }]} onPress={handleClose}>
        {/* A Modal doesn't shrink for the keyboard, so on a small phone it
            covered the Continue button with no way to scroll to it. */}
        <KeyboardAvoidingView behavior="padding" style={styles.backdrop}>
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          {/* Swallows the tap so it doesn't bubble up to the backdrop's
              onPress above — tapping inside the card must not close it. */}
          <Pressable style={[styles.card, { backgroundColor: colors.surface }]} onPress={() => {}}>
            <Pressable
              onPress={handleClose}
              hitSlop={10}
              style={({ pressed }) => [
                styles.closeButton,
                isRTL ? styles.closeButtonRTL : styles.closeButtonLTR,
                pressed && pressedStyle,
              ]}
              accessibilityRole="button"
              accessibilityLabel={t('close')}
            >
              <Ionicons name="close" size={20} color={colors.textMuted} />
            </Pressable>

            {showTabs && (
              <View style={[styles.tabRow, { borderColor: colors.accent }]}>
                <Tab
                  label={t('signInTab')}
                  active={step === STEPS.SIGN_IN}
                  colors={colors}
                  onPress={() => goToStep(STEPS.SIGN_IN)}
                />
                <Tab
                  label={t('signUpTab')}
                  active={step === STEPS.SIGN_UP}
                  colors={colors}
                  onPress={() => goToStep(STEPS.SIGN_UP)}
                />
              </View>
            )}

            {titles[step] && (
              <Text style={[styles.stepTitle, { color: colors.heading }]}>{titles[step]}</Text>
            )}

            {/* Step 1 of sign-up, sign-in, and the start of a reset all
                collect a phone number; only the code steps don't. */}
            {step === STEPS.COMPLETE_PROFILE && (
              <>
                <Text style={[styles.hint, { color: colors.textMuted }]}>
                  {t('completeProfileHint')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      borderColor: colors.inputBorder,
                      color: colors.text,
                      textAlign: isRTL ? 'right' : 'left',
                    },
                  ]}
                  placeholder={`${t('authNamePlaceholder')} *`}
                  placeholderTextColor={colors.placeholderText}
                  value={name}
                  onChangeText={setName}
                  autoFocus
                />
              </>
            )}

            {!onCodeStep && step !== STEPS.COMPLETE_PROFILE && (
              <>
                {step === STEPS.SIGN_UP && (
                  <TextInput
                    style={[
                      styles.input,
                      {
                        borderColor: colors.inputBorder,
                        color: colors.text,
                        textAlign: isRTL ? 'right' : 'left',
                      },
                    ]}
                    placeholder={`${t('authNamePlaceholder')} *`}
                    placeholderTextColor={colors.placeholderText}
                    value={name}
                    onChangeText={setName}
                  />
                )}

                {step === STEPS.RESET_PHONE && (
                  <Text style={[styles.hint, { color: colors.textMuted }]}>
                    {t('authResetHint')}
                  </Text>
                )}

                <PhoneInput
                  value={phone}
                  onChangeText={setPhone}
                  country={country}
                  colors={colors}
                  placeholder={`${t('authPhonePlaceholder')} *`}
                />

                {step !== STEPS.RESET_PHONE && (
                  <PasswordInput
                    style={[styles.input, { borderColor: colors.inputBorder }]}
                    colors={colors}
                    placeholder={`${t('authPasswordPlaceholder')} *`}
                    placeholderTextColor={colors.placeholderText}
                    value={password}
                    onChangeText={setPassword}
                  />
                )}

                {step === STEPS.SIGN_UP && (
                  <>
                    <PasswordInput
                      style={[
                        styles.input,
                        { borderColor: mismatch ? colors.danger : colors.inputBorder },
                      ]}
                      colors={colors}
                      placeholder={`${t('authConfirmPasswordPlaceholder')} *`}
                      placeholderTextColor={colors.placeholderText}
                      value={confirmPassword}
                      onChangeText={setConfirmPassword}
                    />
                    {mismatch && <MismatchNote colors={colors} text={t('passwordsDoNotMatch')} />}
                  </>
                )}
              </>
            )}

            {onCodeStep && (
              <>
                <Text style={[styles.hint, { color: colors.textMuted }]}>
                  {t('authOtpSentSms').replace(
                    '{phone}',
                    toE164(country, phone)
                  )}
                </Text>

                {/* Codes are digits and read left-to-right in both languages,
                    same as the phone field — hence the explicit ltr rather
                    than inheriting the app's RTL mirroring. */}
                <TextInput
                  style={[
                    styles.input,
                    styles.codeInput,
                    { borderColor: colors.inputBorder, color: colors.text },
                  ]}
                  placeholder={OTP_PLACEHOLDER}
                  placeholderTextColor={colors.placeholderText}
                  keyboardType="number-pad"
                  maxLength={OTP_LENGTH}
                  autoComplete="sms-otp"
                  textContentType="oneTimeCode"
                  value={code}
                  onChangeText={(text) =>
                    setCode(toEnglishDigits(text).replace(/[^0-9]/g, '').slice(0, OTP_LENGTH))
                  }
                />

                {step === STEPS.RESET_CODE && (
                  <>
                    <PasswordInput
                      style={[styles.input, { borderColor: colors.inputBorder }]}
                      colors={colors}
                      placeholder={`${t('authNewPasswordPlaceholder')} *`}
                      placeholderTextColor={colors.placeholderText}
                      value={password}
                      onChangeText={setPassword}
                    />
                    <PasswordInput
                      style={[
                        styles.input,
                        { borderColor: mismatch ? colors.danger : colors.inputBorder },
                      ]}
                      colors={colors}
                      placeholder={`${t('authConfirmPasswordPlaceholder')} *`}
                      placeholderTextColor={colors.placeholderText}
                      value={confirmPassword}
                      onChangeText={setConfirmPassword}
                    />
                    {mismatch && <MismatchNote colors={colors} text={t('passwordsDoNotMatch')} />}
                  </>
                )}

                <Pressable
                  onPress={handleResend}
                  disabled={cooldown > 0 || submitting}
                  style={({ pressed }) => [styles.resendRow, pressed && pressedStyle]}
                  hitSlop={8}
                >
                  <Text
                    style={[
                      styles.linkText,
                      { color: cooldown > 0 ? colors.textMuted : colors.accent },
                    ]}
                  >
                    {cooldown > 0
                      ? t('authResendIn').replace('{seconds}', String(cooldown))
                      : t('authResendCode')}
                  </Text>
                </Pressable>
              </>
            )}

            {step === STEPS.SIGN_IN && (
              <Pressable
                onPress={() => goToStep(STEPS.RESET_PHONE)}
                hitSlop={8}
                accessibilityRole="button"
                style={({ pressed }) => [styles.forgotRow, pressed && pressedStyle]}
              >
                <Text style={[styles.linkText, { color: colors.accent }]}>
                  {t('forgotPasswordLink')}
                </Text>
              </Pressable>
            )}

            <Pressable
              style={({ pressed }) => [
                styles.submitButton,
                { backgroundColor: canSubmit ? colors.accent : colors.disabled },
                pressed && pressedStyle,
              ]}
              onPress={handleSubmit}
              disabled={!canSubmit || submitting}
            >
              {submitting ? (
                <ActivityIndicator color={colors.accentText} />
              ) : (
                <Text style={[styles.submitText, { color: colors.accentText }]}>{submitLabel}</Text>
              )}
            </Pressable>

            {/* Shown on sign-up only, because that's the moment someone
                agrees to anything. App Review expects an app whose users
                post listings to say so before the account exists, not
                bury it in Settings.

                It opens the published Terms page rather than the in-app
                screen: this modal lives outside the navigator (see App.js),
                so it has no way to push a route. */}
            {/* A row of two elements rather than one Text with a nested
                pressable Text. Nested-Text presses draw their highlight from
                the parent's layout box, which under RTL lands beside the
                words instead of on them — visible as a grey rectangle to the
                left of the link. A real Pressable carries its own box, so the
                feedback sits exactly where the words are, in both
                directions. */}
            {step === STEPS.SIGN_UP && (
              <View style={styles.termsRow}>
                <Text style={[styles.termsText, { color: colors.textMuted }]}>
                  {t('authTermsPrefix')}{' '}
                </Text>
                <Pressable
                  onPress={() =>
                    Linking.openURL('https://lyaqari.netlify.app/terms/').catch((error) =>
                      console.warn('Could not open the terms page', error)
                    )
                  }
                  hitSlop={6}
                  accessibilityRole="link"
                  style={({ pressed }) => pressed && pressedStyle}
                >
                  <Text style={[styles.termsText, styles.termsLink, { color: colors.accent }]}>
                    {t('authTermsLink')}
                  </Text>
                </Pressable>
              </View>
            )}

            {/* Anything past the first screen gets a way back that doesn't
                mean "close the modal and lose what I typed". Styled as an
                outlined button the same size as the submit button above it:
                as a bare line of red text it read as a warning label rather
                than something to tap. */}
            <Pressable
              onPress={() => (showTabs ? handleClose() : goToStep(STEPS.SIGN_IN))}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.cancelButton,
                // The theme's `border` is #eeeeee — invisible against the
                // card. Outlining it in the same red as its label is what
                // makes it read as a button at a glance.
                { borderColor: colors.danger },
                pressed && pressedStyle,
              ]}
            >
              <Text style={[styles.cancelText, { color: colors.danger }]}>
                {showTabs ? t('authCancel') : t('authBack')}
              </Text>
            </Pressable>
          </Pressable>
        </ScrollView>
        </KeyboardAvoidingView>
      </Pressable>
    </Modal>
  );
}

function MismatchNote({ colors, text }) {
  return <Text style={[styles.mismatchText, { color: colors.danger }]}>{text}</Text>;
}

function Tab({ label, active, colors, onPress }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [
        styles.tab,
        active && { backgroundColor: colors.accent },
        pressed && pressedStyle,
      ]}
    >
      <Text style={[styles.tabText, { color: active ? colors.accentText : colors.accent }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    borderRadius: 16,
    padding: 24,
    // Extra headroom above the tab row specifically, so the close button
    // (position:absolute, ignores this padding) has its own clear strip
    // above it instead of sitting on top of the Sign In/Sign Up tabs.
    paddingTop: 48,
  },
  // isRTL branches explicitly to a literal left/right — no "end", no
  // relying on the app-wide native RTL auto-mirror. A Modal mounts its
  // content into a separate native root, which doesn't reliably inherit
  // either of those, so this is the one spot on the screen that has to
  // pick its own side.
  closeButton: {
    position: 'absolute',
    top: 14,
    zIndex: 1,
    padding: 4,
  },
  closeButtonLTR: {
    right: 14,
  },
  closeButtonRTL: {
    left: 14,
  },
  tabRow: {
    flexDirection: 'row',
    borderRadius: 10,
    borderWidth: 1,
    padding: 3,
    marginBottom: 16,
  },
  tab: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
    borderRadius: 8,
  },
  tabText: {
    fontWeight: '700',
    fontSize: 14,
  },
  stepTitle: {
    fontSize: 18,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 8,
  },
  hint: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
    marginBottom: 16,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 15,
    marginBottom: 12,
  },
  codeInput: {
    textAlign: 'center',
    writingDirection: 'ltr',
    fontSize: 22,
    letterSpacing: 6,
    fontWeight: '700',
  },
  forgotRow: {
    // flexDirection:row + justifyContent (not alignItems/alignSelf) is the
    // RTL-safe way to push content to the trailing edge in this codebase —
    // alignItems:'flex-end' is always physical-right, never flips for Arabic.
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginBottom: 12,
    marginTop: -4,
  },
  resendRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginBottom: 12,
    marginTop: -2,
  },
  mismatchText: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: -6,
    marginBottom: 12,
  },
  linkText: {
    fontSize: 13,
    fontWeight: '600',
  },
  submitButton: {
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 4,
    marginBottom: 12,
  },
  submitText: {
    fontWeight: '700',
    fontSize: 15,
  },
  cancelButton: {
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 12,
    alignItems: 'center',
  },
  cancelText: {
    textAlign: 'center',
    fontWeight: '700',
    fontSize: 15,
  },
  // flexDirection row mirrors itself under RTL, so the prefix and the link
  // stay in reading order in both languages without a branch. flexWrap is
  // there for the longer Arabic sentence on a narrow phone.
  termsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 12,
    // Clear of the Cancel button below, which has no margin of its own.
    marginBottom: 16,
  },
  termsText: {
    fontSize: 12,
    lineHeight: 18,
  },
  termsLink: {
    fontWeight: '700',
    textDecorationLine: 'underline',
  },
});
