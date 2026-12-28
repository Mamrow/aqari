import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import Text from '../components/Text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import SimpleMap from '../components/map/SimpleMap';
import { Ionicons } from '@expo/vector-icons';
import { useAppContext } from '../context/AppContext';
import PlaceholderScreen from '../components/PlaceholderScreen';
import Avatar from '../components/Avatar';
import { useT } from '../i18n/useT';
import { useThemeColors } from '../theme/useThemeColors';
import { WHATSAPP_GREEN } from '../theme/colors';
import {
  LISTING_TYPE_LABEL_KEYS,
  PROPERTY_TYPE_LABEL_KEYS,
  AMENITY_LABEL_KEYS,
  AUDIENCE_LABEL_KEYS,
} from '../data/propertyTypes';
import { REPORT_REASONS, REPORT_REASON_LABEL_KEYS } from '../data/reportReasons';
import { callAgent, whatsappAgent } from '../utils/contactActions';
import { listingWebLink } from '../utils/listingLink';
import StatusScreen from '../components/StatusScreen';
import { roomsText } from '../i18n/roomsText';
import LoadingView from '../components/LoadingView';
import { friendlyErrorMessage } from '../utils/friendlyError';
import { isVideoUrl } from '../utils/media';
import MediaGalleryModal from '../components/MediaGalleryModal';
import GalleryImageItem from '../components/GalleryImageItem';
import { pressedStyle } from '../theme/press';

export default function ListingDetailScreen({ route, navigation }) {
  const { listingId } = route.params;
  const {
    listings,
    saved,
    toggleSave,
    requireAuth,
    theme,
    getMyId,
    reportListing,
    fetchListingContact,
    isAdmin,
    agents,
    fetchSellerProfile,
    blockedSellers,
    blockSeller,
    unblockSeller,
    language,
    dataLoading,
    dataErrors,
    fetchListings,
  } = useAppContext();
  const t = useT();
  const colors = useThemeColors();
  const isRTL = language === 'ar';
  // 'left' is the reading start in both languages: iOS swaps left/right under an
  // RTL layout and Android treats 'left' as the paragraph start, so Arabic text
  // lands on the right. isRTL ? 'right' : 'left' comes out backwards on both —
  // see the RTL note in CLAUDE.md. (TextInputs follow different rules.)
  const rtlText = { textAlign: 'left' };
  // The report note is a TextInput, which keeps the physical side.
  const inputAlign = { textAlign: isRTL ? 'right' : 'left' };
  const insets = useSafeAreaInsets();
  const [galleryIndex, setGalleryIndex] = useState(null);
  // True while a finger is on the small map, so the page doesn't scroll
  // instead of the map panning (see SimpleMap).
  const [mapTouched, setMapTouched] = useState(false);
  const [reportModalVisible, setReportModalVisible] = useState(false);
  const [reportReason, setReportReason] = useState(null);
  const [reportNote, setReportNote] = useState('');
  const [reportSubmitting, setReportSubmitting] = useState(false);

  const listing = listings.find((item) => item.id === listingId);

  // The seller's name and photo for the row that opens their profile. Above
  // the early return below, because it's a hook: after it, a listing that
  // disappears mid-view would change the number of hooks between renders.
  const sellerId = listing?.sellerId;
  const [sellerProfile, setSellerProfile] = useState(null);
  useEffect(() => {
    let cancelled = false;
    fetchSellerProfile(sellerId).then((result) => {
      if (!cancelled) setSellerProfile(result);
    });
    return () => {
      cancelled = true;
    };
  }, [sellerId, fetchSellerProfile]);

  // A shared link or a notification can point at a listing newer than the
  // last fetch, so ask once more before saying it doesn't exist. The ref
  // keeps that to one request per listing; fetchedId says it has settled.
  const requestedRef = useRef(null);
  const [fetchedId, setFetchedId] = useState(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const needsFetch = !listing && !dataLoading && fetchedId !== listingId;
  useEffect(() => {
    if (!needsFetch || requestedRef.current === listingId) return;
    requestedRef.current = listingId;
    fetchListings()
      .catch((error) => console.warn('listing refetch failed', error))
      .finally(() => {
        if (mountedRef.current) setFetchedId(listingId);
      });
  }, [needsFetch, listingId, fetchListings]);

  // A shared link or a notification can open this screen on a cold start,
  // before the listings have loaded: wait for them rather than flashing
  // "not found" for a listing that's about to appear.
  if (!listing && (dataLoading || needsFetch)) {
    return <LoadingView />;
  }

  if (!listing && dataErrors.listings) {
    return (
      <StatusScreen
        variant="error"
        title={t('errorGenericTitle')}
        subtitle={friendlyErrorMessage(dataErrors.listings, t)}
        primaryAction={{
          label: t('tryAgainButton'),
          onPress: () => {
            requestedRef.current = null;
            setFetchedId(null);
          },
        }}
      />
    );
  }

  if (!listing) {
    return <PlaceholderScreen title={t('listingNotFoundTitle')} subtitle={t('listingNotFoundSubtitle')} />;
  }

  const isSaved = saved.includes(listing.id);
  // The owner viewing their own listing gets an Edit button instead of
  // Call/WhatsApp — contacting yourself isn't a real action.
  const isOwner = listing.agentId === getMyId();
  // Looked up from the registered-sellers directory (agents), not stored on
  // the listing itself — the same directory AdminAgentsScreen's verify
  // toggle writes to. A listing whose agent never got registered (shouldn't
  // normally happen — submitListing always upserts one) just shows no name.
  const listingAgent = agents.find((agent) => agent.phone === listing.agentId);
  const isBlocked = blockedSellers.includes(listing.agentId);

  // Reachable from Favorites, a push tap and a shared link, none of which
  // re-check what the map already filters on — so the check lives here too,
  // at the one screen every one of those routes lands on. A listing that is
  // pending, rejected, expired or sold is not something a buyer can act on,
  // and showing it with working Call/WhatsApp buttons quietly undid the
  // admin's moderation decision. The owner still sees their own listing in
  // every state (that's how they reach Edit/Resubmit), and so does an admin.
  const isViewable =
    listing.status === 'approved' &&
    listing.listingState !== 'expired' &&
    listing.listingState !== 'sold';
  if (!isViewable && !isOwner && !isAdmin) {
    return <PlaceholderScreen title={t('listingNotFoundTitle')} subtitle={t('listingNotFoundSubtitle')} />;
  }

  // This screen is reachable from three different stacks (Home, Favorites,
  // My Listings) — 'AddListing' only actually exists inside MyListingsStack,
  // so a plain navigation.navigate('AddListing', ...) works when reached via
  // My Listings but silently fails from Home/Favorites (e.g. an owner
  // browsing the map who taps their own listing, or one they'd favorited).
  // Routing explicitly through the MyListings tab works from all three.
  const handleEdit = () => {
    navigation
      .getParent()
      ?.navigate('MyListings', { screen: 'AddListing', params: { listingId: listing.id } });
  };

  const handleContactError = () => {
    Alert.alert(t('contactErrorTitle'), t('contactErrorMessage'));
  };

  /**
   * The seller's number, which this screen may not have.
   *
   * A signed-out visitor's copy of the listing carries no phone at all — the
   * database withholds it from `anon`, which is what makes "sign in before
   * you can contact a seller" a rule rather than a courtesy (see
   * supabase/migration_hide_seller_phone_from_anon.sql). requireAuth signs
   * them in and replays the tap against this same object, so the number is
   * fetched here, at the moment it's needed, instead of being read off stale
   * state that will never have it.
   */
  const resolveContact = async () => {
    if (listing.agentPhone) return { agentPhone: listing.agentPhone, agentId: listing.agentId };
    return fetchListingContact(listing.id);
  };

  const handleCall = () => {
    requireAuth(async () => {
      const contact = await resolveContact();
      // callAgent's own empty-phone guard fires the error for us if the read
      // came back with nothing.
      callAgent(contact?.agentPhone, handleContactError);
    });
  };

  const handleWhatsapp = () => {
    requireAuth(async () => {
      const contact = await resolveContact();
      const message = t('whatsappMessageTemplate')
        .replace('{title}', listing.title)
        .replace('{link}', listingWebLink(listing.id));
      whatsappAgent(contact?.agentPhone, message, handleContactError);
    });
  };

  // No sign-in required — sharing doesn't write anything, same as browsing.
  const handleShare = () => {
    const message = t('shareMessageTemplate')
      .replace('{title}', listing.title)
      .replace('{price}', listing.price.toLocaleString('en-US'))
      .replace('{currency}', t('priceCurrency'))
      .replace('{area}', listing.area.toLocaleString('en-US'))
      .replace('{areaUnit}', t('areaUnit'))
      .replace('{link}', listingWebLink(listing.id));
    Share.share({ message }).catch(() => {});
  };

  const handleToggleBlock = () => {
    // Blocking is keyed on the seller's phone, which is the same thing the
    // Call button needs and is missing for the same reason — resolve it
    // rather than sending an undefined phone to the block list.
    if (isBlocked) {
      unblockSeller(listing.agentId);
      return;
    }
    requireAuth(async () => {
      const contact = await resolveContact();
      if (!contact?.agentId) {
        handleContactError();
        return;
      }
      Alert.alert(
        t('blockSellerConfirmTitle'),
        t('blockSellerConfirmMessage'),
        [
          { text: t('cancel'), style: 'cancel' },
          {
            text: t('blockSellerButton'),
            style: 'destructive',
            onPress: () => blockSeller(contact.agentId),
          },
        ]
      );
    });
  };

  const openReportModal = () => {
    requireAuth(() => {
      setReportReason(null);
      setReportNote('');
      setReportModalVisible(true);
    });
  };

  const handleSubmitReport = async () => {
    if (!reportReason) return;
    setReportSubmitting(true);
    try {
      await reportListing(listing.id, reportReason, reportNote);
      setReportModalVisible(false);
      Alert.alert(t('reportSubmittedTitle'), t('reportSubmittedMessage'));
    } catch (error) {
      console.warn('reportListing error', error);
      Alert.alert(t('reportErrorTitle'), t('reportErrorMessage'));
    } finally {
      setReportSubmitting(false);
    }
  };

  return (
    <ScrollView
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={styles.container}
      scrollEnabled={!mapTouched}
    >
      {listing.images?.length > 0 ? (
        <FlatList
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.gallery}
          data={listing.images}
          keyExtractor={(uri) => uri}
          renderItem={({ item: uri, index }) => (
            <Pressable
              style={({ pressed }) => pressed && pressedStyle}
              onPress={() => setGalleryIndex(index)}
              accessibilityRole="imagebutton"
              accessibilityLabel={t('a11yPhotoOf')
                .replace('{current}', String(index + 1))
                .replace('{total}', String(listing.images.length))}
              accessibilityHint={t('a11yOpenGalleryHint')}
            >
              {isVideoUrl(uri) ? (
                <View style={[styles.image, styles.videoThumbPlaceholder, { backgroundColor: colors.border }]}>
                  <Ionicons name="play-circle" size={36} color={colors.text} />
                </View>
              ) : (
                <GalleryImageItem uri={uri} style={styles.image} colors={colors} />
              )}
            </Pressable>
          )}
        />
      ) : (
        <View style={[styles.image, styles.imagePlaceholder, { backgroundColor: colors.border }]} />
      )}

      <MediaGalleryModal
        visible={galleryIndex !== null}
        media={listing.images ?? []}
        initialIndex={galleryIndex ?? 0}
        onClose={() => setGalleryIndex(null)}
        topInset={insets.top}
      />

      <View style={styles.headerRow}>
        <Text style={[styles.price, rtlText, { color: colors.accent }]}>
          {listing.price.toLocaleString('en-US')} {t('priceCurrency')}
          {listing.propertyType === 'chalet' && listing.listingType === 'rent' ? ` ${t('perDay')}` : ''}
        </Text>
        <View style={styles.headerActions}>
          <Pressable
            style={({ pressed }) => pressed && pressedStyle}
            onPress={handleShare}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={t('a11yShareListing')}
            testID="listing-share"
          >
            <Ionicons name="share-social-outline" size={24} color={colors.text} />
          </Pressable>
          <Pressable
            style={({ pressed }) => pressed && pressedStyle}
            onPress={() => toggleSave(listing.id)}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={isSaved ? t('a11yUnsaveListing') : t('a11ySaveListing')}
            accessibilityState={{ selected: isSaved }}
            testID="listing-favorite"
          >
            <Ionicons
              name={isSaved ? 'heart' : 'heart-outline'}
              size={26}
              color={colors.danger}
            />
          </Pressable>
        </View>
      </View>

      <Text style={[styles.title, rtlText, { color: colors.text }]}>{listing.title}</Text>
      <Text style={[styles.area, rtlText, { color: colors.textMuted }]}>
        {listing.area.toLocaleString('en-US')} {t('areaUnit')}
        {listing.rooms ? ` · ${roomsText(listing.rooms, language)}` : ''}
      </Text>

      {(listing.propertyType || listing.listingType) && (
        <Text style={[styles.badge, rtlText, { color: colors.accent }]}>
          {[
            listing.propertyType && t(PROPERTY_TYPE_LABEL_KEYS[listing.propertyType]),
            listing.listingType && t(LISTING_TYPE_LABEL_KEYS[listing.listingType]),
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>
      )}

      {listing.audienceTarget && (
        <Text style={[styles.badge, rtlText, { color: colors.textMuted }]}>
          {t('audienceLabel')}: {t(AUDIENCE_LABEL_KEYS[listing.audienceTarget])}
        </Text>
      )}

      {listing.amenities?.length > 0 && (
        <View style={styles.amenitiesRow}>
          {listing.amenities.map((amenity) => (
            <View
              key={amenity}
              style={[styles.amenityChip, { backgroundColor: colors.surface, borderColor: colors.border }]}
            >
              <Text style={[styles.amenityText, { color: colors.text }]}>
                {t(AMENITY_LABEL_KEYS[amenity])}
              </Text>
            </View>
          ))}
        </View>
      )}

      {listing.description ? (
        <Text style={[styles.description, rtlText, { color: colors.text }]}>{listing.description}</Text>
      ) : null}

      {listing.latitude != null && listing.longitude != null && (
        <>
          <Text style={[styles.label, rtlText, { color: colors.textMuted }]}>{t('locationLabel')}</Text>
          <SimpleMap
            onTouchActiveChange={setMapTouched}
            style={styles.map}
            latitude={listing.latitude}
            longitude={listing.longitude}
            zoom={15}
            theme={theme}
            colors={colors}
          />
        </>
      )}

      {/* The seller, opening their profile. Shown to the owner too — it's
          the quickest way to see your own listings the way buyers do. Name
          and photo come from get_seller_profile; the directory entry is the
          fallback name if that RPC isn't installed yet. */}
      {sellerId && (
        <Pressable
          onPress={() =>
            navigation.push('SellerProfile', {
              sellerId,
              name: sellerProfile?.name ?? listingAgent?.name,
            })
          }
          style={({ pressed }) => [
            styles.sellerRow,
            { borderColor: colors.border, backgroundColor: colors.surface },
            pressed && { opacity: 0.7 },
          ]}
          accessibilityRole="button"
          accessibilityLabel={t('sellerProfileTitle')}
          testID="listing-seller-row"
        >
          <Avatar
            uri={sellerProfile?.avatarUrl}
            name={sellerProfile?.name ?? listingAgent?.name}
            size={40}
            colors={colors}
          />
          {/* Both lines hug the start edge through alignItems, not
              textAlign. The label had textAlign on a full-width Text, which
              iOS mirrors under RTL, so "أدرجه" landed on the left while the
              name row — laid out by flexbox — sat on the right. */}
          <View style={styles.sellerRowText}>
            <Text style={[styles.listedByText, { color: colors.textMuted }]}>
              {t('listedByLabel')}
            </Text>
            <View style={styles.listedByRow}>
              <Text style={[styles.sellerName, { color: colors.text }]} numberOfLines={1}>
                {sellerProfile?.name ?? listingAgent?.name ?? t('sellerFallbackName')}
              </Text>
              {(sellerProfile?.verified ?? listingAgent?.verified) && (
                <View style={styles.verifiedBadge}>
                  <Ionicons name="checkmark-circle" size={13} color={colors.accent} />
                  <Text style={[styles.verifiedBadgeText, { color: colors.accent }]}>
                    {t('verifiedAgentLabel')}
                  </Text>
                </View>
              )}
            </View>
          </View>
          <Ionicons
            name={isRTL ? 'chevron-back' : 'chevron-forward'}
            size={18}
            color={colors.textMuted}
          />
        </Pressable>
      )}

      {/* A listing whose seller deleted their account has an empty
          agent_phone (see supabase/functions/delete-account) — showing Call/
          WhatsApp buttons that are guaranteed to fail is worse than not
          showing them at all. Read from hasContact, not the number itself:
          a signed-out visitor is never sent the number, and would otherwise
          see every listing as having no seller. */}
      {isOwner || listing.hasContact ? (
        <View style={styles.actionRow}>
          {isOwner ? (
            <ActionButton
              icon="create-outline"
              label={t('editListingButton')}
              colors={colors}
              onPress={handleEdit}
            />
          ) : (
            <>
              <ActionButton
                icon="call"
                label={t('callButton')}
                colors={colors}
                onPress={handleCall}
                accessibilityLabel={t('a11yCallSeller')}
                testID="listing-call"
              />
              <ActionButton
                icon="logo-whatsapp"
                label={t('whatsappButton')}
                colors={colors}
                backgroundColor={WHATSAPP_GREEN}
                onPress={handleWhatsapp}
                accessibilityLabel={t('a11yWhatsappSeller')}
                testID="listing-whatsapp"
              />
            </>
          )}
        </View>
      ) : (
        <Text style={[styles.sellerUnavailable, { color: colors.textMuted }]}>
          {t('sellerUnavailableMessage')}
        </Text>
      )}

      {!isOwner && (
        <View style={styles.safetyRow}>
          <Pressable
            style={({ pressed }) => [styles.reportLink, pressed && pressedStyle]}
            onPress={openReportModal}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('a11yReportListing')}
            testID="listing-report"
          >
            <Ionicons name="flag-outline" size={14} color={colors.textMuted} />
            <Text style={[styles.reportLinkText, { color: colors.textMuted }]}>
              {t('reportListingButton')}
            </Text>
          </Pressable>
          <Pressable
            style={({ pressed }) => [styles.reportLink, pressed && pressedStyle]}
            onPress={handleToggleBlock}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={isBlocked ? t('a11yUnblockSeller') : t('a11yBlockSeller')}
            accessibilityState={{ selected: isBlocked }}
            testID="listing-block-seller"
          >
            <Ionicons
              name={isBlocked ? 'person-remove' : 'person-remove-outline'}
              size={14}
              color={colors.textMuted}
            />
            <Text style={[styles.reportLinkText, { color: colors.textMuted }]}>
              {isBlocked ? t('unblockSellerButton') : t('blockSellerButton')}
            </Text>
          </Pressable>
        </View>
      )}

      <Modal
        visible={reportModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setReportModalVisible(false)}
        statusBarTranslucent
        navigationBarTranslucent
      >
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
        <Pressable
          style={[styles.reportBackdrop, { backgroundColor: colors.backdrop }]}
          onPress={() => setReportModalVisible(false)}
        >
          <Pressable style={[styles.reportCard, { backgroundColor: colors.surface }]} onPress={() => {}}>
            <Text style={[styles.reportTitle, rtlText, { color: colors.text }]}>{t('reportModalTitle')}</Text>

            {REPORT_REASONS.map((reason) => {
              const active = reportReason === reason;
              return (
                <Pressable
                  key={reason}
                  onPress={() => setReportReason(reason)}
                  style={({ pressed }) => [
                    styles.reportOption,
                    active && { backgroundColor: `${colors.accent}22` },
                    pressed && pressedStyle,
                  ]}
                >
                  <Text
                    style={[
                      styles.reportOptionText,
                      rtlText,
                      { color: active ? colors.accent : colors.text },
                      active && styles.reportOptionTextActive,
                    ]}
                  >
                    {t(REPORT_REASON_LABEL_KEYS[reason])}
                  </Text>
                  {active && <Ionicons name="checkmark" size={18} color={colors.accent} />}
                </Pressable>
              );
            })}

            <TextInput
              style={[styles.reportNoteInput, inputAlign, { borderColor: colors.inputBorder, color: colors.text }]}
              placeholder={t('reportNotePlaceholder')}
              placeholderTextColor={colors.placeholderText}
              value={reportNote}
              onChangeText={setReportNote}
              multiline
            />

            <Pressable
              style={({ pressed }) => [
                styles.reportSubmitButton,
                { backgroundColor: reportReason ? colors.accent : colors.disabled },
                pressed && pressedStyle,
              ]}
              disabled={!reportReason || reportSubmitting}
              onPress={handleSubmitReport}
            >
              <Text style={[styles.reportSubmitText, { color: colors.accentText }]}>
                {reportSubmitting ? '…' : t('reportSubmitButton')}
              </Text>
            </Pressable>
          </Pressable>
        </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </ScrollView>
  );
}

function ActionButton({ icon, label, colors, backgroundColor, onPress, accessibilityLabel, testID }) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.actionButton,
        { backgroundColor: backgroundColor ?? colors.accent },
        pressed && pressedStyle,
      ]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      testID={testID}
    >
      {/* Decorative: the button's own label already carries the meaning. */}
      <Ionicons name={icon} size={20} color={colors.accentText} accessibilityElementsHidden importantForAccessibility="no" />
      <Text style={[styles.actionLabel, { color: colors.accentText }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  container: {
    padding: 16,
    // Breathing room under the last control (Edit/Delete on your own
    // listing), so it never ends flush against the tab bar.
    paddingBottom: 40,
  },
  gallery: {
    marginBottom: 16,
  },
  image: {
    width: 320,
    height: 220,
    borderRadius: 14,
    marginEnd: 10,
  },
  imagePlaceholder: {
    width: '100%',
  },
  videoThumbPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  price: {
    fontSize: 22,
    fontWeight: '700',
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  title: {
    fontSize: 16,
    marginTop: 8,
  },
  area: {
    fontSize: 13,
    marginTop: 4,
  },
  badge: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 8,
  },
  amenitiesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 10,
  },
  amenityChip: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  amenityText: {
    fontSize: 12,
    fontWeight: '600',
  },
  description: {
    fontSize: 14,
    lineHeight: 20,
    marginTop: 16,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 16,
    marginBottom: 8,
  },
  map: {
    width: '100%',
    height: 180,
    borderRadius: 12,
  },
  locationPin: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 3,
    borderColor: '#fff',
  },
  sellerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 16,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sellerRowText: { flex: 1, gap: 2, alignItems: 'flex-start' },
  sellerName: { fontSize: 15, fontWeight: '700', flexShrink: 1 },
  listedByRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    maxWidth: '100%',
  },
  listedByText: {
    fontSize: 13,
  },
  verifiedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  verifiedBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 24,
  },
  sellerUnavailable: {
    marginTop: 24,
    fontSize: 13,
    textAlign: 'center',
  },
  actionButton: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
    gap: 4,
  },
  actionLabel: {
    fontWeight: '700',
    fontSize: 12,
  },
  safetyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: 20,
    marginTop: 14,
  },
  reportLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  reportLinkText: {
    fontSize: 12,
    fontWeight: '600',
  },
  reportBackdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: 32,
  },
  reportCard: {
    borderRadius: 16,
    padding: 16,
  },
  reportTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 8,
    paddingHorizontal: 4,
  },
  reportOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 12,
    borderRadius: 10,
  },
  reportOptionText: {
    fontSize: 15,
    fontWeight: '500',
  },
  reportOptionTextActive: {
    fontWeight: '700',
  },
  reportNoteInput: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    marginTop: 8,
    minHeight: 70,
    textAlignVertical: 'top',
  },
  reportSubmitButton: {
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 12,
  },
  reportSubmitText: {
    fontWeight: '700',
    fontSize: 14,
  },
});
