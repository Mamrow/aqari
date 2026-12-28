import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import Text from '../components/Text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import SimpleMap from '../components/map/SimpleMap';
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';
import { Ionicons } from '@expo/vector-icons';
import { usePreventRemove } from '@react-navigation/native';
import { useAppContext } from '../context/AppContext';
import BoostListingSection from '../components/BoostListingSection';
import { BOOST_PURCHASES_ENABLED } from '../config/features';
import StatusScreen from '../components/StatusScreen';
import { friendlyErrorMessage } from '../utils/friendlyError';
import { TRIPOLI_CENTER, isInLibya } from '../data/constants';
import { CITIES, DISTRICTS, PRIORITY_CITY_KEYS } from '../data/districts';
import {
  LISTING_TYPES,
  propertyTypesForListingType,
  AMENITIES,
  AUDIENCE_OPTIONS,
  CHALET_PROPERTY_TYPE,
  minPhotosForPropertyType,
  LISTING_TYPE_LABEL_KEYS,
  PROPERTY_TYPE_LABEL_KEYS,
  AMENITY_LABEL_KEYS,
  AUDIENCE_LABEL_KEYS,
} from '../data/propertyTypes';
import { useT } from '../i18n/useT';
import { photoWord } from '../i18n/pluralPhotos';
import { useThemeColors } from '../theme/useThemeColors';
import PhoneInput, { fromE164, isValidPhone, toE164 } from '../components/PhoneInput';
import { isRemoteMediaUrl, uploadListingImage, uploadListingVideo } from '../utils/uploadImage';
import { toPlainNumber } from '../utils/digits';
import { isVideoUrl } from '../utils/media';
import { mapWithConcurrency } from '../utils/mapWithConcurrency';
import { pressedStyle } from '../theme/press';

// Each photo is decoded at full size to be resized, so more than a few at once
// can run a weak Android phone out of memory.
const UPLOAD_CONCURRENCY = 3;
// lifecycle-cron deletes files no listing references after a day, so an upload
// kept for a retry is only trusted for half of that.
const UPLOAD_REUSE_MS = 12 * 60 * 60 * 1000;

const INITIAL_REGION = {
  ...TRIPOLI_CENTER,
  latitudeDelta: 0.15,
  longitudeDelta: 0.15,
};

const ROOM_OPTIONS = ['1', '2', '3', '4', '5+'];
const ROOMS_APPLICABLE_TYPES = ['apartment', 'villa'];
// The floor varies by property type — see MIN_PHOTOS_BY_PROPERTY_TYPE in
// src/data/propertyTypes.js. The ceiling doesn't.
const MAX_PHOTOS = 15;
// A one-word "nice" description shouldn't be enough to publish a listing —
// 20 chars is low enough not to be annoying, high enough to rule out that.
const MIN_DESCRIPTION_LENGTH = 20;
const MAX_DESCRIPTION_LENGTH = 1000;

export default function AddListingScreen({ navigation, route }) {
  const { listings, submitListing, updateListing, resubmitRejectedListing, theme, auth, language } =
    useAppContext();
  const t = useT();
  const isRTL = language === 'ar';
  // Every plain block-level label/value Text on this screen needs this
  // explicit — unlike a flex row with an icon (which just visually ends up
  // on the right because the row itself auto-mirrors), a lone full-width
  // Text does NOT auto-align for RTL on its own.
  // 'left' is the reading start in both languages: iOS swaps left/right under an
  // RTL layout and Android treats 'left' as the paragraph start, so Arabic text
  // lands on the right. isRTL ? 'right' : 'left' comes out backwards on both —
  // see the RTL note in CLAUDE.md. (TextInputs follow different rules.)
  const rtlText = { textAlign: 'left' };
  // Sorted by the currently displayed label, not by the fixed key order in
  // districts.js — Arabic and English alphabetical order aren't the same,
  // so this can't be a single hardcoded order.
  const localeSort = (a, b) =>
    t(a.labelKey).localeCompare(t(b.labelKey), language === 'ar' ? 'ar' : 'en');
  // The 4 biggest cities pinned first (in PRIORITY_CITY_KEYS order), then
  // everything else alphabetically by translated label.
  const sortedCities = [...CITIES].sort((a, b) => {
    const ai = PRIORITY_CITY_KEYS.indexOf(a.key);
    const bi = PRIORITY_CITY_KEYS.indexOf(b.key);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return localeSort(a, b);
  });
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();

  const editingId = route.params?.listingId ?? null;
  const existing = editingId ? listings.find((item) => item.id === editingId) : null;

  const [title, setTitle] = useState(existing?.title ?? '');
  // True while a finger is on the small map, so the page doesn't scroll
  // instead of the map panning (see SimpleMap).
  const [mapTouched, setMapTouched] = useState(false);
  const [price, setPrice] = useState(existing ? String(existing.price) : '');
  const [area, setArea] = useState(existing ? String(existing.area) : '');
  // Seeded from whatever's on file — the listing being edited, else the
  // signed-in account's own number — and split back into country + national
  // digits so the picker opens on the right country rather than defaulting to
  // Libya for someone whose account is on a foreign number.
  const seededPhone = fromE164(existing?.agentPhone ?? auth.phone ?? '');
  const [agentPhone, setAgentPhone] = useState(seededPhone.national);
  const [agentCountry] = useState(seededPhone.country);
  const [description, setDescription] = useState(existing?.description ?? '');
  const [images, setImages] = useState(existing?.images ?? []);
  const [listingType, setListingType] = useState(existing?.listingType ?? 'sale');
  const [propertyType, setPropertyType] = useState(existing?.propertyType ?? 'apartment');
  const [propertyTypePickerVisible, setPropertyTypePickerVisible] = useState(false);
  const [city, setCity] = useState(existing?.city ?? null);
  const [district, setDistrict] = useState(existing?.district ?? null);
  // One combined modal instead of two separate popups: picking a city moves
  // to the district step in the same modal (rather than closing it), so
  // assigning a location reads as one continuous menu.
  const [locationPickerVisible, setLocationPickerVisible] = useState(false);
  const [locationPickerStep, setLocationPickerStep] = useState('city'); // 'city' | 'district'
  // Reopening with a city already picked lands back on that city's
  // district step, not the top-level city list — changing your mind about
  // the district shouldn't require re-picking the city first.
  const openLocationPicker = () => {
    Keyboard.dismiss();
    setLocationPickerStep(city ? 'district' : 'city');
    setLocationPickerVisible(true);
  };
  // Districts belong to a specific city — switching city clears whatever
  // district was picked under the previous one rather than leaving a
  // mismatched pairing in place.
  const handleCityChange = (key) => {
    setCity(key);
    setDistrict(null);
    const hasDistricts = DISTRICTS.some((item) => item.city === key);
    if (hasDistricts) {
      setLocationPickerStep('district');
    } else {
      setLocationPickerVisible(false);
    }
  };
  const handleDistrictChange = (key) => {
    setDistrict(key);
    setLocationPickerVisible(false);
  };
  const districtsForCity = [...DISTRICTS.filter((item) => item.city === city)].sort(localeSort);
  const [rooms, setRooms] = useState(existing?.rooms ?? null);
  const [amenities, setAmenities] = useState(existing?.amenities ?? []);
  const [audienceTarget, setAudienceTarget] = useState(existing?.audienceTarget ?? null);
  const [location, setLocation] = useState(
    existing ? { latitude: existing.latitude, longitude: existing.longitude } : TRIPOLI_CENTER
  );
  // The small map takes its camera from initialViewState, once, so moving it
  // to the device's position means remounting it: bumping mapKey does that,
  // at street zoom. A city-wide 11 is right for "somewhere in Tripoli", too
  // far out to pick a building once we know where the person is standing.
  const [mapKey, setMapKey] = useState(0);
  const [mapZoom, setMapZoom] = useState(existing ? 15 : 11);
  const [locating, setLocating] = useState(false);
  // Once the person has tapped a spot, a GPS fix that lands late must not
  // drag the pin away from it.
  const pickedByHandRef = useRef(Boolean(existing));
  const [submitting, setSubmitting] = useState(false);
  const [submittedListing, setSubmittedListing] = useState(null);
  const [submitError, setSubmitError] = useState(null);
  const [uploadProgress, setUploadProgress] = useState(null);
  // Local uri -> { url, uploadedAt }, so a retry doesn't send finished files again.
  const uploadedRef = useRef(new Map());
  // Both read by the leave guard, which can run before the next render.
  const submittingRef = useRef(false);
  const allowLeaveRef = useRef(false);

  useEffect(() => {
    navigation.setOptions({ title: editingId ? t('editListingTitle') : t('addListingTitle') });
  }, [navigation, editingId, t]);

  const handleMapPress = useCallback((coords) => {
    pickedByHandRef.current = true;
    setLocation(coords);
  }, []);

  // Puts the pin (and the map) on where the phone is. Most people add a
  // listing while standing in it, so this saves hunting for the street.
  // The automatic attempt when the screen opens stays quiet if location was
  // refused; the "My location" button (fromButton) asks again, and if
  // location is refused for good it offers the system settings instead.
  const goToDeviceLocation = useCallback(
    async ({ fromButton }) => {
      try {
        let { status, canAskAgain } = await Location.getForegroundPermissionsAsync();
        // The button may always ask. The automatic attempt only asks a phone
        // that has never been asked: after one "no", asking again on every
        // new listing is nagging, and on Android a second "no" is permanent.
        if (status !== 'granted' && canAskAgain && (fromButton || status === 'undetermined')) {
          ({ status } = await Location.requestForegroundPermissionsAsync());
        }
        if (status !== 'granted') {
          // Only when the system can't ask any more: right after someone
          // taps "Don't allow" in the system dialog, a second dialog
          // pointing them to settings would just argue with their answer.
          if (fromButton && !canAskAgain) {
            Alert.alert(t('locationDeniedTitle'), t('locationDeniedMessage'), [
              { text: t('cancel'), style: 'cancel' },
              { text: t('openSettingsLabel'), onPress: () => Linking.openSettings() },
            ]);
          }
          return;
        }
        setLocating(true);
        let position = null;
        try {
          position = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.High,
            mayShowUserSettingsDialog: true,
          });
        } catch {
          // Indoors or with location services off for a moment: the last
          // known fix is usually close enough to start from.
          position = await Location.getLastKnownPositionAsync().catch(() => null);
        }
        if (!position) return;
        const coords = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        };
        // Same rule as the browse map: a phone outside Libya keeps the
        // default, rather than pinning a Libyan listing in another country.
        if (!isInLibya(coords)) return;
        if (!fromButton && pickedByHandRef.current) return;
        if (fromButton) pickedByHandRef.current = true;
        setLocation(coords);
        setMapZoom(16);
        setMapKey((key) => key + 1);
      } catch {
        // Location is a convenience here; the map still works by tapping.
      } finally {
        setLocating(false);
      }
    },
    [t]
  );

  // A new listing opens on the device's position. Editing keeps the saved
  // pin: the person may well not be at the property now.
  useEffect(() => {
    if (!existing) goToDeviceLocation({ fromButton: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Explicit target rather than goBack(): this screen can be reached with no
  // history underneath it (e.g. via the center "+" tab, which redirects
  // straight here — see AddListingRedirect.js), where goBack() has nothing
  // to pop and silently fails, leaving the form stuck on screen.
  // popTo, not navigate: React Navigation 7's navigate() would push a second
  // My Listings on top and leave this form alive underneath it.
  const goToMyListings = () => {
    // A ref, so the leave guard below sees it immediately, without waiting
    // for a render.
    allowLeaveRef.current = true;
    navigation.popTo('MyListingsHome');
  };

  // A new listing is unsaved once something has been typed or picked. An edit
  // only once something differs from what the form opened with.
  const formSnapshot = JSON.stringify([
    title, price, area, agentPhone, description, images, listingType, propertyType,
    rooms, [...amenities].sort(), audienceTarget, city, district,
    location.latitude, location.longitude,
  ]);
  const [initialSnapshot] = useState(formSnapshot);
  const isDirty = editingId
    ? formSnapshot !== initialSnapshot
    : Boolean(title || price || area || description || images.length > 0);

  const confirmDiscard = (onDiscard) => {
    Alert.alert(t('cancelListingConfirmTitle'), t('cancelListingConfirmMessage'), [
      { text: t('stayLabel'), style: 'cancel' },
      { text: t('discardLabel'), style: 'destructive', onPress: onDiscard },
    ]);
  };

  const handleCancel = () => {
    if (submittingRef.current) return;
    if (!isDirty || allowLeaveRef.current) {
      goToMyListings();
      return;
    }
    confirmDiscard(goToMyListings);
  };

  // The Android back button and the iOS back swipe don't go through the
  // header X, and used to drop everything typed without asking.
  usePreventRemove((isDirty || submitting) && !submittedListing, ({ data }) => {
    if (allowLeaveRef.current) {
      navigation.dispatch(data.action);
      return;
    }
    // Leaving mid-upload would hide whether the listing was saved.
    if (submittingRef.current) return;
    confirmDiscard(() => {
      allowLeaveRef.current = true;
      navigation.dispatch(data.action);
    });
  });

  // A close button in the header, through the same discard check as the
  // Cancel button at the bottom of the form. Reached from the "+" tab this
  // screen is the root of its stack and had no way out at the top at all;
  // reached from My Listings, the plain back arrow skipped the check and
  // threw away whatever had been typed.
  useEffect(() => {
    navigation.setOptions({
      headerLeft: () => (
        <Pressable
          onPress={handleCancel}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={t('cancel')}
          style={({ pressed }) => [styles.headerClose, pressed && pressedStyle]}
        >
          <Ionicons name="close" size={26} color={colors.text} />
        </Pressable>
      ),
    });
  });

  const isChalet = propertyType === CHALET_PROPERTY_TYPE;
  const isChaletRental = isChalet && listingType === 'rent';
  const roomsRequired = ROOMS_APPLICABLE_TYPES.includes(propertyType);

  const toggleAmenity = (key) => {
    setAmenities((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );
  };

  // Recomputed as the property type changes, so switching from Apartment to
  // Land relaxes the requirement immediately rather than after a reload.
  // Switching to Rent has to take the property type with it when that type
  // is sale-only: leaving "semi-finished" selected would submit exactly the
  // combination the picker no longer offers, and the database now refuses
  // (migration_no_semi_finished_rentals.sql).
  const handleListingTypeChange = (type) => {
    setListingType(type);
    if (!propertyTypesForListingType(type).includes(propertyType)) {
      setPropertyType('apartment');
    }
  };

  const minPhotos = minPhotosForPropertyType(propertyType);

  const canSubmit =
    title.trim().length > 0 &&
    Number(price) > 0 &&
    Number(area) > 0 &&
    isValidPhone(agentCountry, agentPhone.trim()) &&
    description.trim().length >= MIN_DESCRIPTION_LENGTH &&
    images.length >= minPhotos &&
    images.length <= MAX_PHOTOS &&
    (!roomsRequired || rooms !== null) &&
    (!isChaletRental || audienceTarget !== null);

  // Same conditions as canSubmit, named for the person filling in the form.
  const missingFields = () =>
    [
      !title.trim() && t('listingTitleLabel'),
      !(Number(price) > 0) && t(isChaletRental ? 'dailyPriceLabel' : 'listingPriceLabel'),
      !(Number(area) > 0) && t('listingAreaLabel'),
      !isValidPhone(agentCountry, agentPhone.trim()) && t('agentPhoneLabel'),
      description.trim().length < MIN_DESCRIPTION_LENGTH &&
        t('descriptionTooShort').replace('{min}', String(MIN_DESCRIPTION_LENGTH)),
      roomsRequired && rooms === null && t('roomsLabel'),
      images.length < minPhotos &&
        t('missingPhotosItem')
          .replace('{min}', String(minPhotos))
          .replace('{unit}', photoWord(minPhotos, language)),
      images.length > MAX_PHOTOS && t('tooManyPhotosMessage').replace('{max}', String(MAX_PHOTOS)),
      isChaletRental && audienceTarget === null && t('audienceLabel'),
    ].filter(Boolean);

  const handlePickImage = async () => {
    Keyboard.dismiss();
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) return;
    const remainingSlots = MAX_PHOTOS - images.length;
    if (remainingSlots <= 0) {
      Alert.alert(t('tooManyPhotosTitle'), t('tooManyPhotosMessage').replace('{max}', String(MAX_PHOTOS)));
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images', 'videos'],
      allowsMultipleSelection: true,
      // Caps how many can be picked in one go at whatever's left of the
      // 15-photo max — belt-and-suspenders with the .slice() below, since
      // selectionLimit's enforcement isn't identical across iOS/Android.
      selectionLimit: remainingSlots,
      quality: 0.7,
      // Caps how large a picked video can be — uncompressed phone video can
      // easily be 50MB+/minute, which is what was making buyer-side loading
      // slow. videoExportPreset re-compresses on pick (iOS only); duration
      // cap applies on both platforms.
      videoMaxDuration: 60,
      videoExportPreset: ImagePicker.VideoExportPreset.MediumQuality,
    });
    if (!result.canceled) {
      setImages((prev) =>
        [...prev, ...result.assets.map((asset) => asset.uri)].slice(0, MAX_PHOTOS)
      );
    }
  };

  const removeImage = (uri) => {
    setImages((prev) => prev.filter((item) => item !== uri));
  };

  const handleSubmit = async () => {
    if (submittingRef.current) return;
    if (!canSubmit) {
      Alert.alert(
        t('missingFieldsTitle'),
        missingFields()
          .map((item) => `• ${item}`)
          .join('\n')
      );
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      // Only freshly-picked local media needs uploading — items already on an
      // existing listing (editing) are already public Supabase Storage URLs,
      // and ones that finished in an earlier attempt are reused.
      // Uploads and the DB save are wrapped separately so the failure screen
      // can say which stage actually failed instead of one generic message
      // for both. Progress ticks up as each upload resolves — they run
      // concurrently, so it's a count of finished files, not "file 1, file 2".
      const uploaded = uploadedRef.current;
      const pending = [...new Set(images)].filter((uri) => {
        if (isRemoteMediaUrl(uri)) return false;
        const previous = uploaded.get(uri);
        return !previous || Date.now() - previous.uploadedAt > UPLOAD_REUSE_MS;
      });
      let uploadedSoFar = 0;
      if (pending.length > 0) setUploadProgress({ current: 0, total: pending.length });
      let uploadedImages;
      try {
        await mapWithConcurrency(pending, UPLOAD_CONCURRENCY, async (uri) => {
          const url = isVideoUrl(uri) ? await uploadListingVideo(uri) : await uploadListingImage(uri);
          uploaded.set(uri, { url, uploadedAt: Date.now() });
          uploadedSoFar += 1;
          setUploadProgress({ current: uploadedSoFar, total: pending.length });
        });
        uploadedImages = images.map((uri) =>
          isRemoteMediaUrl(uri) ? uri : uploaded.get(uri).url
        );
      } catch (uploadError) {
        console.warn('Photo upload failed', uploadError);
        setSubmitError(
          friendlyErrorMessage(uploadError, t, { VIDEO_TOO_LARGE: 'videoTooLargeMessage' })
        );
        return;
      } finally {
        setUploadProgress(null);
      }

      const data = {
        title: title.trim(),
        price: Number(price),
        area: Number(area),
        agentPhone: toE164(agentCountry, agentPhone),
        description: description.trim(),
        images: uploadedImages,
        listingType,
        propertyType,
        rooms: roomsRequired ? rooms : null,
        amenities: isChaletRental ? amenities : [],
        audienceTarget: isChaletRental ? audienceTarget : null,
        city,
        district,
        latitude: location.latitude,
        longitude: location.longitude,
      };
      if (editingId) {
        await updateListing(editingId, data);
        // Resubmitting a rejected listing puts it back in front of admin for
        // review — a separate owner-gated RPC, not a plain field update
        // (status is column-locked from a direct client write; see
        // migration_fix_listings_column_lockdown.sql).
        if (existing?.status === 'rejected') {
          await resubmitRejectedListing(editingId);
        }
        // Saved: leaving from here on loses nothing.
        allowLeaveRef.current = true;
        Alert.alert(t('listingUpdatedTitle'), t('listingUpdatedMessage'), [
          { text: t('ok'), onPress: goToMyListings },
        ]);
      } else {
        // Offer Featured right at submission, instead of an "OK" alert that
        // immediately navigates away — see the submittedListing branch below.
        const listing = await submitListing(data);
        allowLeaveRef.current = true;
        setSubmittedListing(listing);
      }
      // Saved, so there is nothing left to retry.
      uploaded.clear();
    } catch (error) {
      console.warn('Listing save failed', error);
      // The form refuses to submit below the minimum, so the database's
      // own listings_min_photos constraint should never fire — but if it
      // does (a client running against a newer rule than it knows about),
      // say which rule was broken instead of "something went wrong".
      setSubmitError(
        friendlyErrorMessage(error, t, { listings_min_photos: 'photosMinimumErrorMessage' })
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (submitting) {
    return (
      <StatusScreen
        variant="loading"
        // The "3/5" progress count on its own didn't say what it was
        // counting — the title now names it explicitly while photos are
        // actually uploading, then switches to the generic save title for
        // the brief final save once uploadProgress clears.
        title={uploadProgress ? t('uploadingPhotosTitle') : t('listingSubmittingTitle')}
        subtitle={uploadProgress ? t('uploadingPhotosSubtitle') : t('listingSubmittingSubtitle')}
        progress={uploadProgress}
      />
    );
  }

  if (submitError) {
    return (
      <StatusScreen
        variant="error"
        title={t('submitErrorTitle')}
        subtitle={submitError}
        primaryAction={{ label: t('tryAgainButton'), onPress: () => setSubmitError(null) }}
      />
    );
  }

  if (submittedListing) {
    return (
      <StatusScreen
        variant="success"
        title={t('listingSubmittedTitle')}
        subtitle={t('listingSubmittedMessage')}
        // "Not now" is an answer to the Boost offer below it — decline the
        // upsell, go to your listings. With BOOST_PURCHASES_ENABLED off
        // there's no offer on the screen, so it was the only button and it
        // was declining nothing: it read as if something had been skipped.
        primaryAction={
          BOOST_PURCHASES_ENABLED
            ? undefined
            : { label: t('goToMyListingsButton'), onPress: goToMyListings }
        }
        secondaryAction={
          BOOST_PURCHASES_ENABLED
            ? { label: t('skipForNowButton'), onPress: goToMyListings }
            : undefined
        }
      >
        {BOOST_PURCHASES_ENABLED && (
          <View style={styles.successBoostSection}>
            <BoostListingSection listing={submittedListing} colors={colors} />
          </View>
        )}
      </StatusScreen>
    );
  }

  return (
    // iOS needs an explicit padding behavior; on Android the window's own
    // adjustResize already moves the layout, and forcing a behavior there
    // double-counts the inset and leaves a gap above the keyboard.
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        scrollEnabled={!mapTouched}
        style={{ backgroundColor: colors.background }}
        contentContainerStyle={[
          styles.container,
          // Without this the submit and cancel buttons sit under the home
          // indicator / gesture bar on tall phones.
          { paddingBottom: styles.container.padding + insets.bottom + 24 },
        ]}
        // A single tap on a button should activate it while the keyboard is
        // open, rather than being swallowed just to dismiss the keyboard.
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
      <Text style={[styles.requiredLegend, rtlText, { color: colors.textMuted }]}>
        {t('requiredFieldsLegend')}
      </Text>

      <RequiredLabel colors={colors} isRTL={isRTL}>{t('listingTitleLabel')}</RequiredLabel>
      <TextInput
        style={[
          styles.input,
          { borderColor: colors.inputBorder, color: colors.text, textAlign: language === 'ar' ? 'right' : 'left' },
        ]}
        placeholder={t('listingTitlePlaceholder')}
        placeholderTextColor={colors.placeholderText}
        value={title}
        onChangeText={setTitle}
      />

      <RequiredLabel colors={colors} isRTL={isRTL}>
        {t(isChaletRental ? 'dailyPriceLabel' : 'listingPriceLabel')}
      </RequiredLabel>
      <TextInput
        style={[styles.input, { borderColor: colors.inputBorder, color: colors.text }]}
        placeholder={t('listingPricePlaceholder')}
        placeholderTextColor={colors.placeholderText}
        keyboardType="numeric"
        value={price}
        onChangeText={(text) => setPrice(toPlainNumber(text))}
      />

      <RequiredLabel colors={colors} isRTL={isRTL}>{t('listingAreaLabel')}</RequiredLabel>
      <TextInput
        style={[styles.input, { borderColor: colors.inputBorder, color: colors.text }]}
        placeholder={t('listingAreaPlaceholder')}
        placeholderTextColor={colors.placeholderText}
        keyboardType="numeric"
        value={area}
        onChangeText={(text) => setArea(toPlainNumber(text))}
      />

      <RequiredLabel colors={colors} isRTL={isRTL}>{t('agentPhoneLabel')}</RequiredLabel>
      <PhoneInput
        value={agentPhone}
        onChangeText={setAgentPhone}
        country={agentCountry}
        colors={colors}
        placeholder={t('authPhonePlaceholder')}
      />

      <RequiredLabel colors={colors} isRTL={isRTL}>{t('descriptionLabel')}</RequiredLabel>
      <TextInput
        style={[
          styles.input,
          styles.textArea,
          // Overrides .input's marginBottom:16 — the char-count/warning text
          // right below needs to read as attached to this box, not to
          // whatever section heading happens to follow it.
          styles.textAreaSpacing,
          { borderColor: colors.inputBorder, color: colors.text, textAlign: language === 'ar' ? 'right' : 'left' },
        ]}
        placeholder={t('descriptionPlaceholder')}
        placeholderTextColor={colors.placeholderText}
        multiline
        numberOfLines={4}
        maxLength={MAX_DESCRIPTION_LENGTH}
        value={description}
        onChangeText={setDescription}
      />
      {/* Hidden on an untouched/empty field — showing "too short" before the
          user has typed anything reads as an error on a form they haven't
          gotten to yet. Once they've typed something, this doubles as the
          length counter once they clear the minimum. */}
      {description.length > 0 && (
        <Text
          style={[
            styles.charCount,
            {
              color: description.trim().length < MIN_DESCRIPTION_LENGTH ? colors.danger : colors.textMuted,
            },
          ]}
        >
          {description.trim().length < MIN_DESCRIPTION_LENGTH
            ? t('descriptionTooShort').replace('{min}', String(MIN_DESCRIPTION_LENGTH))
            : `${description.length}/${MAX_DESCRIPTION_LENGTH}`}
        </Text>
      )}

      <Text style={[styles.label, styles.sectionSpacing, rtlText, { color: colors.textMuted }]}>
        {t('purposeLabel')}
      </Text>
      <View style={styles.chipRow}>
        {LISTING_TYPES.map((type) => (
          <Chip
            key={type}
            label={t(LISTING_TYPE_LABEL_KEYS[type])}
            active={listingType === type}
            colors={colors}
            onPress={() => handleListingTypeChange(type)}
          />
        ))}
      </View>

      <Text style={[styles.label, styles.sectionSpacing, rtlText, { color: colors.textMuted }]}>
        {t('propertyTypeLabel')}
      </Text>
      <Pressable
        onPress={() => {
          Keyboard.dismiss();
          setPropertyTypePickerVisible(true);
        }}
        style={({ pressed }) => [
          styles.dropdownField,
          { borderColor: colors.inputBorder },
          pressed && { opacity: 0.6 },
        ]}
      >
        <Text style={[rtlText, { color: colors.text }]}>{t(PROPERTY_TYPE_LABEL_KEYS[propertyType])}</Text>
        <Ionicons name="chevron-down" size={16} color={colors.textMuted} />
      </Pressable>

      <Modal
        visible={propertyTypePickerVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setPropertyTypePickerVisible(false)}
        statusBarTranslucent
        navigationBarTranslucent
      >
        <Pressable
          style={[styles.pickerModalBackdrop, { backgroundColor: colors.backdrop }]}
          onPress={() => setPropertyTypePickerVisible(false)}
        >
          <Pressable
            style={[styles.pickerModalCard, { backgroundColor: colors.surface }]}
            onPress={() => {}}
          >
            <ModalCloseButton
              onPress={() => setPropertyTypePickerVisible(false)}
              colors={colors}
              label={t('close')}
              isRTL={isRTL}
            />
            <Text style={[styles.pickerModalTitle, rtlText, { color: colors.text }]}>
              {t('propertyTypeLabel')}
            </Text>
            <ScrollView>
              {propertyTypesForListingType(listingType).map((type) => {
                const active = propertyType === type;
                return (
                  <Pressable
                    key={type}
                    onPress={() => {
                      setPropertyType(type);
                      setPropertyTypePickerVisible(false);
                    }}
                    style={({ pressed }) => [
                      styles.pickerOption,
                      active && { backgroundColor: `${colors.accent}22` },
                      pressed && pressedStyle,
                    ]}
                  >
                    <Text
                      style={[
                        styles.pickerOptionText,
                        rtlText,
                        { color: active ? colors.accent : colors.text },
                        active && styles.pickerOptionTextActive,
                      ]}
                    >
                      {t(PROPERTY_TYPE_LABEL_KEYS[type])}
                    </Text>
                    {active && <Ionicons name="checkmark" size={18} color={colors.accent} />}
                  </Pressable>
                );
              })}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      <Text style={[styles.label, styles.sectionSpacing, rtlText, { color: colors.textMuted }]}>
        {t('cityLabel')}
      </Text>
      <Pressable
        onPress={openLocationPicker}
        style={({ pressed }) => [
          styles.dropdownField,
          { borderColor: colors.inputBorder },
          pressed && { opacity: 0.6 },
        ]}
      >
        <Text style={[rtlText, { color: city ? colors.text : colors.placeholderText }]}>
          {!city
            ? t('cityPlaceholder')
            : district
            ? t(DISTRICTS.find((item) => item.key === district)?.labelKey)
            : t(CITIES.find((item) => item.key === city)?.labelKey)}
        </Text>
        <Ionicons name="chevron-down" size={16} color={colors.textMuted} />
      </Pressable>

      <Modal
        visible={locationPickerVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setLocationPickerVisible(false)}
        statusBarTranslucent
        navigationBarTranslucent
      >
        <Pressable
          style={[styles.pickerModalBackdrop, { backgroundColor: colors.backdrop }]}
          onPress={() => setLocationPickerVisible(false)}
        >
          <Pressable
            style={[styles.pickerModalCard, { backgroundColor: colors.surface }]}
            onPress={() => {}}
          >
            <ModalCloseButton
              onPress={() => setLocationPickerVisible(false)}
              colors={colors}
              label={t('close')}
              isRTL={isRTL}
            />
            <View style={[styles.pickerModalHeaderRow, { justifyContent: isRTL ? 'flex-end' : 'flex-start' }]}>
              {locationPickerStep === 'district' && (
                <Pressable
                  onPress={() => setLocationPickerStep('city')}
                  hitSlop={10}
                  style={({ pressed }) => [styles.pickerModalBackButton, pressed && pressedStyle]}
                >
                  <Ionicons
                    name={language === 'ar' ? 'chevron-forward' : 'chevron-back'}
                    size={20}
                    color={colors.accent}
                  />
                </Pressable>
              )}
              <Text style={[styles.pickerModalTitle, rtlText, { color: colors.text }]}>
                {locationPickerStep === 'city'
                  ? t('cityLabel')
                  : t(CITIES.find((item) => item.key === city)?.labelKey)}
              </Text>
            </View>
            <ScrollView>
              {locationPickerStep === 'city'
                ? sortedCities.map((item) => {
                    const active = city === item.key;
                    return (
                      <Pressable
                        key={item.key}
                        onPress={() => handleCityChange(item.key)}
                        style={({ pressed }) => [
                          styles.pickerOption,
                          active && { backgroundColor: `${colors.accent}22` },
                          pressed && pressedStyle,
                        ]}
                      >
                        <Text
                          style={[
                            styles.pickerOptionText,
                            rtlText,
                            { color: active ? colors.accent : colors.text },
                            active && styles.pickerOptionTextActive,
                          ]}
                        >
                          {t(item.labelKey)}
                        </Text>
                        {active && <Ionicons name="checkmark" size={18} color={colors.accent} />}
                      </Pressable>
                    );
                  })
                : ['skip', ...districtsForCity.map((item) => item.key)].map((key) => {
                    const active = key === 'skip' ? !district : district === key;
                    const label =
                      key === 'skip' ? t('districtSkipOption') : t(DISTRICTS.find((item) => item.key === key).labelKey);
                    return (
                      <Pressable
                        key={key}
                        onPress={() => handleDistrictChange(key === 'skip' ? null : key)}
                        style={({ pressed }) => [
                          styles.pickerOption,
                          active && { backgroundColor: `${colors.accent}22` },
                          pressed && pressedStyle,
                        ]}
                      >
                        <Text
                          style={[
                            styles.pickerOptionText,
                            rtlText,
                            { color: active ? colors.accent : colors.text },
                            active && styles.pickerOptionTextActive,
                          ]}
                        >
                          {label}
                        </Text>
                        {active && <Ionicons name="checkmark" size={18} color={colors.accent} />}
                      </Pressable>
                    );
                  })}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      {roomsRequired && (
        <>
          <RequiredLabel colors={colors} isRTL={isRTL} style={styles.sectionSpacing}>
            {t('roomsLabel')}
          </RequiredLabel>
          <View style={styles.chipRow}>
            {ROOM_OPTIONS.map((option) => (
              <Chip
                key={option}
                label={option}
                active={rooms === option}
                colors={colors}
                onPress={() => setRooms(option)}
              />
            ))}
          </View>
        </>
      )}

      {isChaletRental && (
        <>
          <Text style={[styles.label, styles.sectionSpacing, rtlText, { color: colors.textMuted }]}>
            {t('amenitiesLabel')}
          </Text>
          <View style={styles.chipRow}>
            {AMENITIES.map((key) => (
              <Chip
                key={key}
                label={t(AMENITY_LABEL_KEYS[key])}
                active={amenities.includes(key)}
                colors={colors}
                onPress={() => toggleAmenity(key)}
              />
            ))}
          </View>
        </>
      )}

      {isChaletRental && (
        <>
          <RequiredLabel colors={colors} isRTL={isRTL} style={styles.sectionSpacing}>
            {t('audienceLabel')}
          </RequiredLabel>
          <View style={styles.chipRow}>
            {AUDIENCE_OPTIONS.map((option) => (
              <Chip
                key={option}
                label={t(AUDIENCE_LABEL_KEYS[option])}
                active={audienceTarget === option}
                colors={colors}
                onPress={() => setAudienceTarget(option)}
              />
            ))}
          </View>
        </>
      )}

      <RequiredLabel colors={colors} isRTL={isRTL} style={styles.sectionSpacing}>
        {t('photosLabel')}
      </RequiredLabel>
      {/* Shown from zero photos, not just once one has been added: the
          minimum now depends on the property type, so it's a requirement
          worth reading before picking photos rather than a running total
          discovered afterwards. */}
      <Text style={[styles.photosHint, rtlText, { color: colors.textMuted }]}>
        {t('photosCountHint')
          .replace('{count}', String(images.length))
          .replace('{min}', String(minPhotos))
          .replace('{unit}', photoWord(minPhotos, language))
          .replace('{max}', String(MAX_PHOTOS))}
      </Text>
      <View style={styles.photoRow}>
        {images.map((uri) =>
          isVideoUrl(uri) ? (
            <View key={uri} style={styles.photoThumbWrapper}>
              <View style={[styles.photoThumb, styles.videoThumbPlaceholder, { backgroundColor: colors.border }]}>
                <Ionicons name="play-circle" size={28} color={colors.text} />
              </View>
              <Pressable
                style={({ pressed }) => [
                  styles.removePhotoButton,
                  { backgroundColor: colors.danger },
                  pressed && pressedStyle,
                ]}
                onPress={() => removeImage(uri)}
                accessibilityRole="button"
                accessibilityLabel={t('a11yRemoveMedia')}
                hitSlop={8}
                testID="add-listing-remove-media"
              >
                <Ionicons name="close" size={12} color="#fff" />
              </Pressable>
            </View>
          ) : (
            <View key={uri} style={styles.photoThumbWrapper}>
              <Image source={{ uri }} style={styles.photoThumb} />
              <Pressable
                style={({ pressed }) => [
                  styles.removePhotoButton,
                  { backgroundColor: colors.danger },
                  pressed && pressedStyle,
                ]}
                onPress={() => removeImage(uri)}
                accessibilityRole="button"
                accessibilityLabel={t('a11yRemoveMedia')}
                hitSlop={8}
                testID="add-listing-remove-media"
              >
                <Ionicons name="close" size={12} color="#fff" />
              </Pressable>
            </View>
          )
        )}
        {images.length < MAX_PHOTOS && (
          <Pressable
            style={({ pressed }) => [
              styles.addPhotoButton,
              { borderColor: colors.accent },
              pressed && pressedStyle,
            ]}
            onPress={handlePickImage}
            accessibilityRole="button"
            accessibilityLabel={t('a11yAddMedia')}
            testID="add-listing-add-media"
          >
            <Ionicons name="camera" size={20} color={colors.accent} />
          </Pressable>
        )}
      </View>

      <Text style={[styles.label, styles.sectionSpacing, rtlText, { color: colors.textMuted }]}>
        {t('locationLabel')}
      </Text>
      <Text style={[styles.hint, rtlText, { color: colors.textMuted }]}>{t('locationHint')}</Text>
      <View style={styles.mapWrap}>
        <SimpleMap
          key={mapKey}
          onTouchActiveChange={setMapTouched}
          style={styles.map}
          latitude={location.latitude}
          longitude={location.longitude}
          zoom={mapZoom}
          onPress={handleMapPress}
          theme={theme}
          colors={colors}
        />
        <Pressable
          onPress={() => goToDeviceLocation({ fromButton: true })}
          disabled={locating}
          accessibilityRole="button"
          accessibilityLabel={t('myLocationLabel')}
          style={({ pressed }) => [
            styles.myLocationButton,
            { backgroundColor: colors.surface },
            pressed && pressedStyle,
          ]}
        >
          {locating ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <Ionicons name="locate" size={22} color={colors.accent} />
          )}
        </Pressable>
      </View>

      <Pressable
        style={({ pressed }) => [
          styles.submitButton,
          { backgroundColor: canSubmit ? colors.accent : colors.disabled, opacity: pressed ? 0.85 : 1 },
        ]}
        onPress={handleSubmit}
        // Pressable while incomplete (muted colour only), so a tap can say
        // what is missing.
        disabled={submitting}
      >
        {submitting ? (
          <ActivityIndicator color={colors.accentText} />
        ) : (
          <Text style={[styles.submitText, { color: colors.accentText }]}>
            {editingId ? t('saveChanges') : t('submitForReview')}
          </Text>
        )}
      </Pressable>

      <Pressable
        style={({ pressed }) => [styles.cancelButton, pressed && { opacity: 0.6 }]}
        onPress={handleCancel}
        disabled={submitting}
      >
        <Text style={[styles.cancelText, { color: colors.danger }]}>{t('cancel')}</Text>
      </Pressable>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

// A red "*" appended to a field label — only for fields canSubmit actually
// gates on, not decorative on every label (amenities/city stay unmarked
// since they're genuinely optional).
function RequiredLabel({ children, colors, style, isRTL }) {
  return (
    <Text style={[styles.label, style, { color: colors.textMuted, textAlign: 'left' }]}>
      {children} <Text style={{ color: colors.danger }}>*</Text>
    </Text>
  );
}

function ModalCloseButton({ onPress, colors, label, isRTL }) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={10}
      style={({ pressed }) => [
        styles.pickerModalCloseButton,
        isRTL ? styles.pickerModalCloseButtonRTL : styles.pickerModalCloseButtonLTR,
        pressed && pressedStyle,
      ]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Ionicons name="close" size={20} color={colors.textMuted} />
    </Pressable>
  );
}

function Chip({ label, active, colors, onPress }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        { borderColor: colors.accent },
        active && { backgroundColor: colors.accent },
        pressed && { opacity: 0.6 },
      ]}
    >
      <Text style={[styles.chipText, { color: active ? colors.accentText : colors.accent }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  container: {
    padding: 20,
  },
  successBoostSection: {
    width: '100%',
    marginTop: 8,
  },
  label: {
    fontSize: 14,
    marginBottom: 6,
  },
  photosHint: {
    fontSize: 12,
    marginBottom: 10,
  },
  charCount: {
    fontSize: 12,
    textAlign: 'right',
    marginTop: 4,
  },
  requiredLegend: {
    fontSize: 12,
    marginBottom: 12,
  },
  sectionSpacing: {
    marginTop: 12,
  },
  hint: {
    fontSize: 12,
    marginBottom: 10,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 15,
    marginBottom: 16,
  },
  textArea: {
    minHeight: 90,
    textAlignVertical: 'top',
  },
  textAreaSpacing: {
    marginBottom: 4,
  },
  dropdownField: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 16,
  },
  pickerModalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: 32,
  },
  pickerModalCard: {
    borderRadius: 16,
    padding: 16,
    // Extra headroom above the title/back row specifically, so the close
    // button (position:absolute, ignores this padding) has its own clear
    // strip instead of sitting on top of them.
    paddingTop: 40,
    maxHeight: '70%',
  },
  pickerModalTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 8,
    paddingHorizontal: 8,
  },
  // isRTL branches explicitly to a literal left/right — no "end", no
  // relying on the app-wide native RTL auto-mirror. A Modal mounts its
  // content into a separate native root, which doesn't reliably inherit
  // either of those, so this is the one spot on the screen that has to
  // pick its own side.
  pickerModalCloseButton: {
    position: 'absolute',
    top: 12,
    zIndex: 1,
    padding: 4,
  },
  pickerModalCloseButtonLTR: {
    right: 12,
  },
  pickerModalCloseButtonRTL: {
    left: 12,
  },
  pickerModalHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  pickerModalBackButton: {
    padding: 4,
    marginBottom: 8,
  },
  pickerOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 12,
    borderRadius: 10,
  },
  pickerOptionText: {
    fontSize: 15,
    fontWeight: '500',
  },
  pickerOptionTextActive: {
    fontWeight: '700',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 6,
  },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 18,
    borderWidth: 1,
  },
  chipText: {
    fontWeight: '600',
    fontSize: 13,
  },
  photoRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginBottom: 6,
  },
  photoThumbWrapper: {
    width: 72,
    height: 72,
  },
  photoThumb: {
    width: 72,
    height: 72,
    borderRadius: 8,
  },
  videoThumbPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  removePhotoButton: {
    position: 'absolute',
    top: -6,
    end: -6,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addPhotoButton: {
    width: 72,
    height: 72,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
  },
  mapWrap: {
    marginBottom: 20,
  },
  map: {
    width: '100%',
    height: 340,
    borderRadius: 12,
  },
  myLocationButton: {
    position: 'absolute',
    top: 12,
    end: 12,
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  headerClose: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  locationPin: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 3,
    borderColor: '#fff',
  },
  submitButton: {
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 8,
  },
  submitText: {
    fontWeight: '700',
    fontSize: 15,
  },
  cancelButton: {
    paddingVertical: 14,
    alignItems: 'center',
  },
  cancelText: {
    fontWeight: '600',
    fontSize: 14,
  },
});
