import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Dimensions,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  FlatList,
  RefreshControl,
} from 'react-native';
import Text from '../components/Text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
// Apple Maps on iOS, MapLibre + MapTiler on Android. Metro picks the right
// implementation from the .ios.js / .android.js pair, so nothing here — and
// nothing in the two other map screens — branches on Platform itself. Both
// sides share the same props, the same ref API (`centerOn`), the same
// supercluster index and the same marker components, so the two platforms
// cluster identically and the pins are pixel-identical; only the map
// underneath differs. See src/components/map/.
import ListingsMap from '../components/map/ListingsMap';
import { Image as ExpoImage } from 'expo-image';
import * as Location from 'expo-location';
import { useAppContext } from '../context/AppContext';
import ListingCard from '../components/ListingCard';
import PlaceholderScreen from '../components/PlaceholderScreen';
import LoadingView from '../components/LoadingView';
import StatusScreen from '../components/StatusScreen';
import { friendlyErrorMessage } from '../utils/friendlyError';
import SearchBar from '../components/SearchBar';
import MultiSlider from '@ptomasroos/react-native-multi-slider';
import { CITIES, DISTRICTS, PRIORITY_CITY_KEYS } from '../data/districts';
import {
  LISTING_TYPES,
  propertyTypesForListingType,
  AUDIENCE_OPTIONS,
  CHALET_PROPERTY_TYPE,
  LISTING_TYPE_LABEL_KEYS,
  PROPERTY_TYPE_LABEL_KEYS,
  AUDIENCE_LABEL_KEYS,
} from '../data/propertyTypes';
import { useT } from '../i18n/useT';
import { useThemeColors } from '../theme/useThemeColors';
import { listingMatchesSearch } from '../utils/searchListings';
import { FEATURED_GOLD } from '../theme/colors';
import { BOOST_PURCHASES_ENABLED } from '../config/features';
import { pressedStyle } from '../theme/press';
import PermissionPrimer from '../components/PermissionPrimer';
import AsyncStorage from '@react-native-async-storage/async-storage';

const FEATURED_CARD_WIDTH = 160;
const FEATURED_CARD_GAP = 12;
// Continuous-drift speed, not a per-card jump interval — see the auto-scroll
// effect below. Slow on purpose: a card (160px + 12px gap) takes ~7s to
// drift by at this rate. Tick is 100ms, not the original 50ms — same speed
// (increment is scaled to match), but half as many scrollToOffset/bridge
// calls per second, which is what was making a light tap sometimes lose to
// the scroll view's own gesture recognition and occasionally showing a
// laggy "catch up" jump under any JS-thread pressure.
const FEATURED_SCROLL_SPEED = 25; // px/second
const FEATURED_SCROLL_TICK_MS = 100;


// Slider bounds for the price filter, per purpose. The ends of the range
// stand in for "no lower/upper bound" (same meaning the old empty-string
// min/max had), so listings past the top still show up when the upper thumb
// is left at the max.
//
// Sale and rent aren't the same order of magnitude and can't share a scale:
// a flat sells for hundreds of thousands, and rents for a couple of thousand
// a month. On a 0–2,000,000 slider the entire rental market sits inside the
// first 1% of the track — every rent in the country is indistinguishable
// from zero, and a 5,000 step can't even express the difference between a
// 1,500 and a 3,500 apartment.
//
// Round LYD figures, not derived from live listing data, so the scale
// doesn't shift under someone's feet as new listings come in.
const PRICE_RANGES = {
  sale: { min: 0, max: 2000000, step: 5000 },
  // Covers monthly apartment rents and the nightly chalet rates in the same
  // scale, since both are listed as 'rent'.
  rent: { min: 0, max: 20000, step: 250 },
};
// pickerModalBackdrop has 32px padding each side, pickerModalCard has 16px
// padding each side, and the slider thumbs need a little breathing room of
// their own so they don't clip against the card edge mid-drag.
const SLIDER_WIDTH = Dimensions.get('window').width - 32 * 2 - 16 * 2 - 24;

// List-view-only sort options — map view has no meaningful sort order (pin
// position is spatial), so this never affects marker iteration. 'featured'
// is the default/floor: featured listings always lead regardless of which
// sort is picked, this only reorders within each of those two groups.
const SORT_OPTIONS = ['featured', 'priceAsc', 'priceDesc', 'newest', 'areaDesc'];
const SORT_LABEL_KEYS = {
  featured: 'sortFeatured',
  priceAsc: 'sortPriceAsc',
  priceDesc: 'sortPriceDesc',
  newest: 'sortNewest',
  areaDesc: 'sortAreaDesc',
};

// The whole country, not just Tripoli metro — the app now covers Benghazi,
// Misrata, Sabha, and more (see data/districts.js), so someone opening the
// app from any of those should still get their real location, not get
// silently forced back to Tripoli. Only zooming to the device's real GPS
// position when it falls inside this box is what stops the map opening on a
// user's actual location if they're browsing from genuinely overseas.
const LIBYA_BOUNDS = { minLat: 19.5, maxLat: 33.2, minLon: 9.3, maxLon: 25.2 };

// Remembers a "not now" on the location explainer, so it's asked once rather
// than at every launch. Deliberately separate from the OS permission state,
// which this never touches.
const LOCATION_PRIMER_DECLINED_KEY = '@aqari/location_primer_declined';

// Shared by every filter modal below (and mirrored in AuthModal) — "end",
// not "right", so it lands top-right in English and top-left in Arabic on
// its own, no isRTL branch needed.
// isRTL branches explicitly to a literal left/right — no "end", no relying
// on the app-wide native RTL auto-mirror. A Modal mounts its content into a
// separate native root, which doesn't reliably inherit either of those, so
// this is the one spot on the screen that has to pick its own side.
/**
 * One row of the filter menu: what the facet is, what it's currently set to,
 * and a chevron into its picker. The value is coloured when it's an actual
 * choice rather than the default, so a glance down the sheet shows what's
 * been narrowed without reading every line.
 */
/** A single selectable option — property type, city, district, sort, audience. */
function OptionRow({ label, active, colors, filterAccent, onPress }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      style={({ pressed }) => [
        styles.pickerOption,
        active && { backgroundColor: `${filterAccent}22` },
        pressed && pressedStyle,
      ]}
    >
      <Text
        style={[
          styles.pickerOptionText,
          { color: active ? filterAccent : colors.text },
          active && styles.pickerOptionTextActive,
        ]}
      >
        {label}
      </Text>
      {active && <Ionicons name="checkmark" size={18} color={filterAccent} />}
    </Pressable>
  );
}

function FilterFacetRow({ label, value, active, colors, filterAccent, isRTL, onPress, last }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}`}
      style={({ pressed }) => [
        styles.facetRow,
        { borderBottomColor: colors.border },
        // The last row's divider would otherwise float in the gap above the
        // footer buttons, reading as an unfinished edge.
        last && styles.facetRowLast,
        pressed && { opacity: 0.6 },
      ]}
    >
      <View style={styles.facetTextBlock}>
        <Text style={[styles.facetLabel, { color: colors.text }]}>{label}</Text>
        <Text
          style={[styles.facetValue, { color: active ? filterAccent : colors.textMuted }]}
          numberOfLines={1}
        >
          {value}
        </Text>
      </View>
      <Ionicons
        name={isRTL ? 'chevron-back' : 'chevron-forward'}
        size={18}
        color={colors.textMuted}
      />
    </Pressable>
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

// Deliberately isolated from HomeMapScreen's own state/re-render cycle.
// MultiSlider's onValuesChange fires on every pixel of drag; wiring that
// straight to HomeMapScreen's minPrice/maxPrice state re-rendered the whole
// screen — live MapView included — dozens of times a second while dragging,
// which is what fed react-native-map-clustering into React's own "Maximum
// update depth exceeded" crash. Keeping the live drag position in this
// component's own state means dragging never touches HomeMapScreen at all;
// the real minPrice/maxPrice only updates once, via onApply, when the user
// actually confirms.
// Formatting a number that turned out not to be one is the difference
// between a wrong label and a dead app: `undefined.toLocaleString()` throws,
// and in a release build an uncaught throw closes the app outright.
const formatPrice = (value) => (Number.isFinite(value) ? value.toLocaleString('en-US') : '0');

/**
 * Price range as a section of the filter sheet rather than its own modal.
 * Keeps a draft while you drag, so the map isn't re-filtering on every
 * intermediate value, and commits when Apply is pressed.
 */
function PriceRangeSection({ minPrice, maxPrice, range, onApply, onDragStart, onDragEnd, colors, t }) {
  const [draftMin, setDraftMin] = useState(minPrice);
  const [draftMax, setDraftMax] = useState(maxPrice);

  // Re-sync when the committed values change under us — a Clear from the menu
  // page happens while this section is still mounted.
  useEffect(() => {
    setDraftMin(minPrice);
    setDraftMax(maxPrice);
  }, [minPrice, maxPrice]);

  return (
    <View>
        <View style={styles.priceValueRow}>
          <Text style={[styles.priceValueText, { color: colors.text }]}>
            {formatPrice(draftMin)}
          </Text>
          <Text style={[styles.priceInputSeparator, { color: colors.textMuted }]}>—</Text>
          <Text style={[styles.priceValueText, { color: colors.text }]}>
            {draftMax >= range.max ? `${formatPrice(range.max)}+` : formatPrice(draftMax)}
          </Text>
        </View>
        <View style={styles.priceSliderWrap}>
          <MultiSlider
            values={[draftMin, draftMax]}
            min={range.min}
            max={range.max}
            step={range.step}
            sliderLength={SLIDER_WIDTH}
            onValuesChangeStart={onDragStart}
            onValuesChangeFinish={onDragEnd}
            onValuesChange={(values) => {
              // Defensive on purpose: this fires continuously during a drag,
              // and anything non-numeric getting into state surfaces one
              // render later as `undefined.toLocaleString()` — a crash in the
              // middle of dragging, nowhere near the cause.
              const [nextMin, nextMax] = Array.isArray(values) ? values : [];
              if (Number.isFinite(nextMin)) setDraftMin(nextMin);
              if (Number.isFinite(nextMax)) setDraftMax(nextMax);
            }}
            allowOverlap={false}
            snapped
            selectedStyle={{ backgroundColor: colors.accent }}
            unselectedStyle={{ backgroundColor: colors.inputBorder }}
            markerStyle={{
              backgroundColor: colors.accent,
              borderWidth: 0,
              height: 22,
              width: 22,
            }}
            pressedMarkerStyle={{ height: 26, width: 26 }}
            containerStyle={styles.priceSliderContainer}
            trackStyle={styles.priceSliderTrack}
          />
        </View>
        <View style={styles.priceButtonRow}>
          <Pressable
            style={({ pressed }) => [
              styles.priceClearButton,
              { borderColor: colors.inputBorder },
              pressed && pressedStyle,
            ]}
            onPress={() => {
              setDraftMin(range.min);
              setDraftMax(range.max);
            }}
          >
            <Text style={[styles.priceClearButtonText, { color: colors.textMuted }]}>
              {t('clearFilter')}
            </Text>
          </Pressable>
          <Pressable
            style={({ pressed }) => [
              styles.priceApplyButton,
              { backgroundColor: colors.accent },
              pressed && pressedStyle,
            ]}
            // onApply is what closes this page — there is no onClose here.
            // The modal this section was extracted from had one, and the
            // leftover call to it was a ReferenceError: undefined identifier,
            // thrown the moment Apply was pressed.
            onPress={() => onApply(draftMin, draftMax)}
          >
            <Text style={[styles.priceApplyButtonText, { color: colors.accentText }]}>
              {t('applyFilter')}
            </Text>
          </Pressable>
        </View>
    </View>
  );
}

export default function HomeMapScreen({ navigation }) {
  const { listings, blockedSellers, theme, dataLoading, dataErrors, fetchListings, language } =
    useAppContext();
  const t = useT();
  const isRTL = language === 'ar';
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
  const filterAccent = theme === 'dark' ? '#66A3FF' : colors.accent;
  const insets = useSafeAreaInsets();
  const [viewMode, setViewMode] = useState('map'); // 'map' | 'list'
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await fetchListings();
    } finally {
      setRefreshing(false);
    }
  };
  // Viewport tracking and clustering now live inside ListingsMap — each
  // platform's map reports its viewport differently, so that stayed with the
  // implementation rather than leaking up here. All this screen needs back is
  // `centerOn`, for the one-time GPS recenter below.
  const mapRef = useRef(null);
  // Only turns on once we've confirmed the device's real GPS fix is inside
  // Libya — stays off for denied permission, a fix outside Libya, or before
  // the one-time location effect below has resolved.
  const [showsUserLocation, setShowsUserLocation] = useState(false);
  const [locationPrimerVisible, setLocationPrimerVisible] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [listingType, setListingType] = useState('sale');
  const [selectedPropertyTypes, setSelectedPropertyTypes] = useState([]);
  // Numeric, not string state — the price filter is a drag-only slider now,
  // there's no typed digit input to normalize with toEnglishDigits anymore.
  // The ends of the active range mean "no bound", same as
  // the old empty-string min/max did.
  const [minPrice, setMinPrice] = useState(PRICE_RANGES.sale.min);
  const [maxPrice, setMaxPrice] = useState(PRICE_RANGES.sale.max);
  const [cityFilter, setCityFilter] = useState('all');
  const [districtFilter, setDistrictFilter] = useState('all');
  // One combined modal instead of two separate popups: picking a city moves
  // to the district step in the same modal (rather than closing it), so
  // choosing a location reads as one continuous menu — "all of this city"
  // is just the first option of that second step, not a whole separate pill.
  const [locationFilterStep, setLocationFilterStep] = useState('city'); // 'city' | 'district'
  // Reopening with a city already picked lands back on that city's
  // district step, not the top-level city list — changing your mind about
  // the district shouldn't require re-picking the city first.
  const openLocationFilter = () => {
    setLocationFilterStep(cityFilter !== 'all' ? 'district' : 'city');
    setLocationFilterVisible(true);
  };
  // Picking a place moves the map to it. Filtering alone used to leave the
  // camera wherever it was, so choosing Benghazi from a map of Tripoli
  // emptied the screen — the listings matched the filter, they were just
  // 600km outside the viewport, which reads as "the filter broke".
  //
  // Ceilings, not targets — moveTo only zooms out to them, never in, so
  // picking a place slides the map across rather than diving into it.
  // Standard 256px-tile scale (see MAPLIBRE_ZOOM_OFFSET).
  const CITY_ZOOM = 11.5;
  const DISTRICT_ZOOM = 13;

  const handleCityFilterChange = (key) => {
    setCityFilter(key);
    setDistrictFilter('all');
    if (key === 'all') {
      setSheetPage('menu');
      return;
    }
    const city = CITIES.find((item) => item.key === key);
    if (city) mapRef.current?.moveTo(city.latitude, city.longitude, CITY_ZOOM);

    const hasDistricts = DISTRICTS.some((item) => item.city === key);
    if (hasDistricts) {
      setLocationFilterStep('district');
    } else {
      setSheetPage('menu');
    }
  };
  const handleDistrictFilterChange = (key) => {
    setDistrictFilter(key);
    setSheetPage('menu');
    if (key === 'all') {
      // Back to the whole city rather than staying zoomed into whichever
      // district was showing.
      const city = CITIES.find((item) => item.key === cityFilter);
      if (city) mapRef.current?.moveTo(city.latitude, city.longitude, CITY_ZOOM);
      return;
    }
    const district = DISTRICTS.find((item) => item.key === key);
    if (district) {
      mapRef.current?.moveTo(district.latitude, district.longitude, DISTRICT_ZOOM);
    }
  };
  // The map isn't mounted in list view, so a place picked there couldn't move
  // it, and switching over showed Tripoli whatever the filter said. The short
  // wait is for the new map: it ignores camera moves until it's attached.
  const pickedPlaceRef = useRef(null);
  pickedPlaceRef.current =
    DISTRICTS.find((item) => item.key === districtFilter) ??
    CITIES.find((item) => item.key === cityFilter) ??
    null;
  useEffect(() => {
    const place = pickedPlaceRef.current;
    if (viewMode !== 'map' || !place) return undefined;
    const timer = setTimeout(() => {
      mapRef.current?.moveTo(
        place.latitude,
        place.longitude,
        place.city ? DISTRICT_ZOOM : CITY_ZOOM
      );
    }, 500);
    return () => clearTimeout(timer);
  }, [viewMode]);
  const [audienceFilter, setAudienceFilter] = useState('all');
  const [filterSheetVisible, setFilterSheetVisible] = useState(false);
  // Which page of the sheet is showing. One modal, several pages — see the
  // sheet's own comment for why it isn't one modal per facet.
  const [sheetPage, setSheetPage] = useState('menu');
  // The price slider is a horizontal drag living inside the sheet's vertical
  // ScrollView; both want the same gesture. Locking the scroll while a marker
  // is held gives the slider undisputed ownership of the drag.
  const [sheetScrollEnabled, setSheetScrollEnabled] = useState(true);

  const closeFilterSheet = () => {
    setFilterSheetVisible(false);
    // Reset on the way out, not on the way in: reopening should land on the
    // menu, but resetting on open would fight the page you just navigated to.
    setSheetPage('menu');
  };

  // Back goes city-list-ward first when you're deep in the location drill,
  // then to the menu — the same shape as a nav stack.
  const goBackInSheet = () => {
    if (sheetPage === 'location' && locationFilterStep === 'district') {
      setLocationFilterStep('city');
      return;
    }
    setSheetPage('menu');
  };

  const [sortBy, setSortBy] = useState('featured');
  // Real measured height of the floating topBar, not a hardcoded guess — the
  // filter pill row's actual height varies (wraps to a second line once a
  // long-enough label like "Price: Low to High" no longer fits, vs. staying
  // on one line for "Default"/"All"), so a fixed offset for the content
  // below it was either too much (awkward gap) or too little (overlap)
  // depending on which filter/sort label happened to be active. Starts at 0
  // before the first layout pass; self-corrects on the next render, same
  // "brief flash while it settles" tradeoff already accepted elsewhere on
  // this screen (e.g. the captured price-pin images).
  const [topBarHeight, setTopBarHeight] = useState(0);
  // How many listings are inside the map's current viewport. Null until the
  // map has reported once — "not measured yet" and "measured, none" have to
  // stay distinguishable, or the banner flashes on the first frame.
  const [visibleCount, setVisibleCount] = useState(null);
  // Measured separately from the whole bar: in list view the opaque header
  // stops after the segment, and the list starts right under it, with the
  // Filters button floating over the cards.
  const [listHeaderHeight, setListHeaderHeight] = useState(0);
  const districtsForCityFilter =
    cityFilter === 'all' ? [] : [...DISTRICTS.filter((item) => item.city === cityFilter)].sort(localeSort);
  const [searchQuery, setSearchQuery] = useState('');

  // Switching Sale/Rent resets the secondary filters — a property-type/audience
  // choice made under one purpose isn't necessarily meaningful under the other.
  const priceRange = PRICE_RANGES[listingType] ?? PRICE_RANGES.sale;

  const handleListingTypeChange = (type) => {
    setListingType(type);
    setSelectedPropertyTypes([]);
    setAudienceFilter('all');
    // The two purposes have different price scales, so a bound carried over
    // from the other one is meaningless — 300,000 as a monthly rent filter
    // would silently hide every rental there is.
    const nextRange = PRICE_RANGES[type] ?? PRICE_RANGES.sale;
    setMinPrice(nextRange.min);
    setMaxPrice(nextRange.max);
  };
  // Istiraha rentals get an extra audience sub-filter (Families/Youth) — that
  // distinction is specific to renting a chalet short-term, not buying one.
  const showAudienceFilter = listingType === 'rent' && selectedPropertyTypes.includes(CHALET_PROPERTY_TYPE);
  const formatFilterSummary = (category, values) => {
    const selected = values.filter(Boolean);
    if (selected.length === 0) return category;
    if (selected.length === 1) return selected[0];
    return `${category} ${selected.length.toLocaleString(language === 'ar' ? 'ar' : 'en')}`;
  };
  // Its own format, not formatFilterSummary — "Properties" (not "Property
  // Type") when nothing's picked, the type name itself for exactly one, and
  // "Type: 3" (not "Property Type 3") once 2+ are selected.
  const propertyTypeSummary =
    selectedPropertyTypes.length === 0
      ? t('propertiesLabel')
      : selectedPropertyTypes.length === 1
        ? t(PROPERTY_TYPE_LABEL_KEYS[selectedPropertyTypes[0]])
        : `${t('propertyTypeShortLabel')}: ${selectedPropertyTypes.length.toLocaleString(
            language === 'ar' ? 'ar' : 'en'
          )}`;
  const priceSummary = formatFilterSummary(
    t('priceFilterLabel'),
    minPrice > priceRange.min || maxPrice < priceRange.max
      ? [
          `${minPrice.toLocaleString('en-US')} - ${
            maxPrice >= priceRange.max ? '∞' : maxPrice.toLocaleString('en-US')
          }`,
        ]
      : []
  );
  const locationSummary = formatFilterSummary(
    t('cityLabel'),
    cityFilter === 'all'
      ? []
      : [
          districtFilter === 'all'
            ? t(CITIES.find((item) => item.key === cityFilter)?.labelKey)
            : t(DISTRICTS.find((item) => item.key === districtFilter)?.labelKey),
        ]
  );
  const sortSummary = t(SORT_LABEL_KEYS[sortBy]);

  // What the badge on the Filters button counts: only choices the user
  // actively made, so the default state shows no badge at all. Sort only
  // counts in list view, where it's the only place it has any effect.
  const narrowingFilterCount =
    (selectedPropertyTypes.length > 0 ? 1 : 0) +
    (cityFilter !== 'all' ? 1 : 0) +
    (minPrice > priceRange.min || maxPrice < priceRange.max ? 1 : 0) +
    (showAudienceFilter && audienceFilter !== 'all' ? 1 : 0);
  const activeFilterCount =
    narrowingFilterCount + (viewMode === 'list' && sortBy !== 'featured' ? 1 : 0);

  const sheetTitle = {
    menu: t('filtersLabel'),
    propertyType: t('propertyTypeLabel'),
    location:
      locationFilterStep === 'district'
        ? t(CITIES.find((item) => item.key === cityFilter)?.labelKey ?? 'cityLabel')
        : t('cityLabel'),
    price: t('priceFilterLabel'),
    audience: t('audienceLabel'),
    sort: t('sortLabel'),
  }[sheetPage];

  // Zooms out only as far as the matching listings need. The padding keeps
  // them out from under the floating search bar at the top and clear of the
  // screen edges, so a pin can't be fitted into view and then sit behind the
  // bar that asked for it.
  const showAllOnMap = () => {
    mapRef.current?.showListings({
      top: insets.top + 12 + topBarHeight + 24,
      right: 48,
      bottom: 64,
      left: 48,
    });
  };

  const clearAllFilters = () => {
    setSelectedPropertyTypes([]);
    setCityFilter('all');
    setDistrictFilter('all');
    setMinPrice(priceRange.min);
    setMaxPrice(priceRange.max);
    setAudienceFilter('all');
    setSortBy('featured');
  };

  // Both views show the same thing when nothing matches, and both offer the
  // way out. Without it the map is just empty — no pins, no explanation, and
  // no hint that a filter three screens deep is the reason — and the only
  // escape is reopening the sheet and remembering what you set.
  //
  // The copy splits on whether any filter is actually on: "nothing matches
  // your filters" is wrong and confusing when there are simply no listings
  // in the area, and that's the state a brand-new user is most likely to hit.
  // Sorting never hides anything, so it isn't counted here.
  const emptyState = {
    icon: 'search-outline',
    title: t('homeEmptyTitle'),
    subtitle:
      narrowingFilterCount > 0
        ? t('homeEmptyFilteredSubtitle')
        : t(searchQuery.trim() ? 'homeEmptySearchSubtitle' : 'homeEmptySubtitle'),
    action:
      narrowingFilterCount > 0
        ? { label: t('clearFiltersButton'), onPress: clearAllFilters }
        : undefined,
  };

  // Buyer-facing map/list only ever shows admin-approved listings, filtered by
  // purpose + type — featured ones are pinned to the top of that same list
  // (not a separate section) via the sort below.
  // Memoized because this runs the whole table through a filter and a sort,
  // and the screen re-renders on every keystroke in the search box, every map
  // region change and every context update. The dependency list is exactly
  // the inputs below it.
  const filteredListings = useMemo(() => listings
    .filter((listing) => {
      if (listing.status !== 'approved' || listing.listingType !== listingType) return false;
      if (blockedSellers.includes(listing.agentId)) return false;
      // Sold/rented is excluded the same way expired is — gone from buyer
      // browsing regardless of which one, just for a different reason.
      if (listing.listingState === 'expired' || listing.listingState === 'sold') return false;
      if (selectedPropertyTypes.length > 0 && !selectedPropertyTypes.includes(listing.propertyType)) return false;
      if (minPrice > priceRange.min && listing.price < minPrice) return false;
      if (maxPrice < priceRange.max && listing.price > maxPrice) return false;
      if (cityFilter !== 'all' && listing.city !== cityFilter) return false;
      if (districtFilter !== 'all' && listing.district !== districtFilter) return false;
      if (showAudienceFilter && audienceFilter !== 'all' && listing.audienceTarget !== audienceFilter) {
        return false;
      }
      if (!listingMatchesSearch(listing, searchQuery)) return false;
      return true;
    })
    // Featured stays the floor regardless of sortBy — only reorders within
    // each of the two featured/non-featured groups. 'featured' itself picks
    // no secondary order (0), same as the original behavior before sorting
    // was added.
    .sort((a, b) => {
      if (a.isFeatured !== b.isFeatured) return a.isFeatured ? -1 : 1;
      switch (sortBy) {
        case 'priceAsc':
          return a.price - b.price;
        case 'priceDesc':
          return b.price - a.price;
        case 'newest':
          return new Date(b.createdAt) - new Date(a.createdAt);
        case 'areaDesc':
          return b.area - a.area;
        default:
          return 0;
      }
    }), [
    listings,
    listingType,
    blockedSellers,
    selectedPropertyTypes,
    minPrice,
    maxPrice,
    priceRange,
    cityFilter,
    districtFilter,
    showAudienceFilter,
    audienceFilter,
    searchQuery,
    sortBy,
  ]);

  // Panned somewhere with nothing in it, while listings do exist elsewhere.
  // Distinct from emptyState above, and deliberately quieter: panning across
  // empty ground is normal map use, not an error, and a full card thrown up
  // every time you cross the sea would be worse than saying nothing. A
  // banner states the fact and offers the way back.
  //
  // Only once the map has actually measured (visibleCount !== null), so it
  // can't appear before the first region event arrives.
  //
  // Below filteredListings, and that placement is the whole point: this read
  // it from above it in build 17, and Babel had already rewritten the const
  // to a var, so instead of a temporal-dead-zone ReferenceError it silently
  // read undefined and threw "Cannot read property 'length' of undefined" on
  // every launch.
  const showNoListingsHere =
    viewMode === 'map' && filteredListings.length > 0 && visibleCount === 0;

  // Map view's own bottom carousel — independent of the sale/rent/type
  // filters above, same as the list view's featured-first sort.
  // Matches the currently selected Sale/Rent tab — mixing both together in
  // the same carousel made it unclear which purpose a featured card was for.
  const featuredListings = useMemo(
    () =>
      listings.filter(
        (listing) =>
          listing.status === 'approved' &&
          listing.listingState !== 'expired' &&
          listing.listingState !== 'sold' &&
          listing.isFeatured &&
          listing.listingType === listingType
      ),
    [listings, listingType]
  );
  const featuredListRef = useRef(null);
  // Rendered 2x back-to-back — the minimum that keeps the wrap seamless
  // (there's always one full copy's width still ahead when the reset
  // happens, so it lands on pixel-identical content instead of a visible
  // jump-cut). Kept to 2, not 3: if you drag manually past the copy
  // boundary, onScrollEndDrag/onMomentumScrollEnd below silently normalizes
  // the resting position back into the first copy's range, so there's never
  // a dead end and nothing keeps showing duplicated content once you let go.
  const featuredLoopData =
    featuredListings.length > 1 ? [...featuredListings, ...featuredListings] : featuredListings;
  const featuredScrollXRef = useRef(0);
  // Paused for the whole duration of any touch contact — not just a
  // confirmed drag — so the drift can never fight a tap. Without this, the
  // content could shift by a pixel or two under a finger that's just
  // resting to tap a card, which is enough for the tap gesture to read as a
  // scroll and get swallowed instead of opening the listing.
  const featuredDraggingRef = useRef(false);
  // Guards every scrollToOffset call (both below) until the FlatList has
  // actually measured its content at least once. Calling scrollToOffset
  // before that — which the old code did immediately on mount via the
  // listingType effect below — is what RN's own
  // "scrollToOffset may not be called in RTL before content is laid out"
  // warning is about, and in Arabic (RTL) it wasn't just a harmless
  // console warning: the offset it computed before layout was wrong, which
  // is what made the carousel occasionally lag then jump/"glitch."
  const featuredCarouselReadyRef = useRef(false);

  const oneSetWidth = featuredListings.length * (FEATURED_CARD_WIDTH + FEATURED_CARD_GAP);

  // Switching Sale/Rent swaps in a different (often shorter) filtered list —
  // without this, the carousel could be left scrolled past the end of the
  // new list, or drifting from a stale offset that no longer matches it.
  useEffect(() => {
    featuredScrollXRef.current = 0;
    if (!featuredCarouselReadyRef.current) return;
    featuredListRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [listingType]);

  // A slow, continuous drift rather than a jump-pause-jump cadence — a
  // discrete scrollToIndex tick every few seconds reads as an abrupt flick;
  // this instead nudges the offset by a tiny amount on a fast timer, which
  // is what actually looks like a smooth, unhurried scroll. Wraps by
  // subtracting exactly one copy's width once it's crossed, landing back on
  // identical content — the actual seamless loop, not a visible reset.
  useEffect(() => {
    if (featuredListings.length <= 1) return undefined;
    const incrementPerTick = FEATURED_SCROLL_SPEED * (FEATURED_SCROLL_TICK_MS / 1000);
    const interval = setInterval(() => {
      if (featuredDraggingRef.current || !featuredCarouselReadyRef.current) return;
      featuredScrollXRef.current += incrementPerTick;
      if (featuredScrollXRef.current >= oneSetWidth) {
        featuredScrollXRef.current -= oneSetWidth;
      }
      featuredListRef.current?.scrollToOffset({ offset: featuredScrollXRef.current, animated: false });
    }, FEATURED_SCROLL_TICK_MS);
    return () => clearInterval(interval);
  }, [featuredListings.length, oneSetWidth]);

  // After any manual drag, silently fold the resting position back into the
  // first copy's range — lets you drag as far as you like without ever
  // hitting a dead end or settling somewhere that shows the duplicated tail.
  const normalizeFeaturedScroll = (offsetX) => {
    const normalized = oneSetWidth > 0 ? offsetX % oneSetWidth : offsetX;
    featuredScrollXRef.current = normalized;
    if (normalized !== offsetX) {
      featuredListRef.current?.scrollToOffset({ offset: normalized, animated: false });
    }
  };

  // Shared across every mini-card so they all flash in sync — whole card
  // pulses, same treatment as ListingCard itself.
  const featuredFlashAnim = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (featuredListings.length === 0) return undefined;
    // Dips to 0.85, not lower — low enough to read as a pulse, but never
    // faint enough to wash the card out against the map underneath it.
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(featuredFlashAnim, { toValue: 0.85, duration: 550, useNativeDriver: true }),
        Animated.timing(featuredFlashAnim, { toValue: 1, duration: 550, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [featuredListings.length, featuredFlashAnim]);

  // Centres the map on the device, once permission actually exists. Split out
  // of the effect below so the "ask first" path and the "already granted"
  // path can both reach it.
  const centerOnDeviceLocation = useCallback(async () => {
  // Getting a fix can fail even with permission granted — indoors, in a
  // basement, with location services briefly unavailable. iOS reports
  // that as kCLErrorDomain error 0, and uncaught it went to Sentry as an
  // unhandled rejection on ordinary launches. It isn't an error from the
  // user's point of view: the map just opens on its default area.
  //
  // The last known position is the fallback before giving up. It's
  // usually there, and slightly stale is fine for choosing where the map
  // opens.
  let position = null;
  try {
    position = await Location.getCurrentPositionAsync({
      // The default is Balanced (roughly city-block accuracy). Request the
      // best available fix so the native user-location marker and initial
      // map center use the device's precise GPS position when the OS allows it.
      accuracy: Location.Accuracy.Highest,
      mayShowUserSettingsDialog: true,
    });
  } catch {
    position = await Location.getLastKnownPositionAsync().catch(() => null);
  }
  if (!position) return;
  const { latitude, longitude } = position.coords;
  const isInLibya =
    latitude >= LIBYA_BOUNDS.minLat &&
    latitude <= LIBYA_BOUNDS.maxLat &&
    longitude >= LIBYA_BOUNDS.minLon &&
    longitude <= LIBYA_BOUNDS.maxLon;
  // Outside Libya (e.g. browsing from genuinely overseas): keep the
  // default Tripoli-centered camera instead of zooming to wherever the
  // device actually is, and don't show the native blue dot either — it
  // would just be sitting off in another country, out of context.
  if (!isInLibya) return;
  setShowsUserLocation(true);
  mapRef.current?.centerOn(latitude, longitude);
  }, []);

  // Ask in our own words before the system asks in its.
  //
  // This used to call requestForegroundPermissionsAsync() directly from a
  // mount effect, so the OS dialog appeared the instant the app opened —
  // before anyone had seen what the app is for. On Android that's expensive
  // in a way it isn't on iOS: the dialog carries no explanation of ours (the
  // system writes that copy), and two refusals make the refusal permanent,
  // with no way back except the system settings screen. A reflexive "Deny"
  // in the first two seconds costs the feature for good.
  //
  // So: ask the OS what it already knows, and only interrupt when a real
  // answer is still available.
  useEffect(() => {
    (async () => {
      const { status, canAskAgain } = await Location.getForegroundPermissionsAsync();
      // Already granted — nothing to ask, just use it.
      if (status === 'granted') {
        centerOnDeviceLocation();
        return;
      }
      // Already refused for good. The map opens on its default area and says
      // nothing about it; a prompt that can't lead anywhere is just nagging.
      if (!canAskAgain) return;
      // Asked once and declined: don't ask again on every launch. The primer
      // is a one-time explanation, not a recurring interruption.
      const declined = await AsyncStorage.getItem(LOCATION_PRIMER_DECLINED_KEY);
      if (declined === 'true') return;
      setLocationPrimerVisible(true);
      // Location only decides where the map opens, so a failure here is not
      // something to show.
    })().catch((error) => console.warn('location check failed', error));
  }, [centerOnDeviceLocation]);

  const handleAllowLocation = useCallback(async () => {
    setLocationPrimerVisible(false);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status === 'granted') centerOnDeviceLocation();
    } catch (error) {
      console.warn('location request failed', error);
    }
  }, [centerOnDeviceLocation]);

  const handleDeclineLocation = useCallback(async () => {
    setLocationPrimerVisible(false);
    // Remembered so the next launch doesn't re-open it. Note this never
    // reaches the OS — the system prompt is untouched and still available
    // from the device's own settings, so saying "not now" here forecloses
    // nothing.
    try {
      await AsyncStorage.setItem(LOCATION_PRIMER_DECLINED_KEY, 'true');
    } catch (error) {
      console.warn('location primer save failed', error);
    }
  }, []);

  const toggleViewMode = useCallback(() => {
    setViewMode((prev) => (prev === 'map' ? 'list' : 'map'));
    setSelectedId(null);
  }, []);

  const selectedListing = filteredListings.find((item) => item.id === selectedId);
  // Tapping a pin shows the card; the next tap is usually into the listing.
  // Start fetching its photos now, into the same cache the detail screen
  // reads from, so they're already there when it opens instead of loading
  // one by one in front of the person.
  const selectedImages = selectedListing?.images;
  useEffect(() => {
    if (selectedImages?.length) ExpoImage.prefetch(selectedImages, 'memory-disk');
  }, [selectedImages]);

  // The carousel below only actually renders (and its FlatList only exists
  // as a live native instance) when this is true — a fresh mount means a
  // fresh instance with nothing measured yet, so the "ready" gate above
  // must be reset in step with it, not just set once and left stale across
  // a hide/show cycle (e.g. selecting then deselecting a map pin).
  const featuredCarouselVisible =
    BOOST_PURCHASES_ENABLED && viewMode === 'map' && !selectedListing && featuredListings.length > 0;
  if (!featuredCarouselVisible) {
    featuredCarouselReadyRef.current = false;
  }

  const openDetail = useCallback(
    (listingId) => navigation.navigate('ListingDetail', { listingId }),
    [navigation]
  );

  // topBar itself sits at `insets.top + 12` (its own top offset below the
  // status bar/notch) — content below it starts right after that plus its
  // real measured height plus a small breathing-room gap, instead of a
  // magic number tuned for whatever the filter row happened to look like at
  // the time.
  const contentTopOffset = insets.top + 12 + topBarHeight + 16;
  // The list's own offset stops at the bottom of the opaque header — its
  // measured height already includes the top inset, since in list view the
  // header starts at the very top of the screen. Anything more leaves a band
  // of empty background between the header and the first card.
  const listTopOffset = listHeaderHeight + 4;

  if (dataLoading) {
    return <LoadingView />;
  }

  if (dataErrors.listings && listings.length === 0) {
    return (
      <StatusScreen
        variant="error"
        title={t('errorGenericTitle')}
        subtitle={friendlyErrorMessage(dataErrors.listings, t)}
        primaryAction={{ label: t('tryAgainButton'), onPress: fetchListings }}
      />
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      {viewMode === 'map' ? (
        <>
          <ListingsMap
            ref={mapRef}
            listings={filteredListings}
            selectedId={selectedId}
            onSelectListing={setSelectedId}
            showsUserLocation={showsUserLocation}
            theme={theme}
            colors={colors}
            onVisibleCountChange={setVisibleCount}
          />
          {/* A card over the map rather than instead of it. The map is still
              worth panning when a filter is too narrow — replacing it would
              take away the one control that fixes the problem. pointerEvents
              is set on the wrapper so the map keeps receiving gestures
              everywhere the card isn't. */}
          {/* Centred. The usual reason to keep a map message out of the
              middle is that it covers pins, and this only ever shows when
              there are no pins in view — so there's nothing under it to hide,
              and the middle is where you're already looking while you pan. */}
          {showNoListingsHere && (
            <View style={styles.mapAreaBanner} pointerEvents="box-none">
              <View
                style={[
                  styles.mapAreaBannerCard,
                  { backgroundColor: colors.surface, borderColor: colors.border },
                ]}
              >
                {/* 13pt, side by side with Show all. At 16pt the two didn't fit
                    on a phone and the message was cut off; no numberOfLines, so
                    a narrow screen wraps it instead of truncating. */}
                <Ionicons name="location-outline" size={16} color={colors.textMuted} />
                {/* textAlign 'left' rather than a branch on isRTL: Yoga
                    mirrors it under RTL, so 'left' is the reading edge in
                    both languages — right in Arabic, left in English. The
                    intuitive-looking isRTL ? 'right' : 'left' renders
                    backwards here (see the RTL note in CLAUDE.md). */}
                <Text
                  style={[styles.mapAreaBannerText, { color: colors.text, textAlign: 'left' }]}
                >
                  {t('mapNoListingsHere')}
                </Text>
                <Pressable
                  style={({ pressed }) => pressed && pressedStyle}
                  onPress={showAllOnMap}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={t('mapShowAllButton')}
                >
                  <Text style={[styles.mapAreaBannerAction, { color: colors.accent }]}>
                    {t('mapShowAllButton')}
                  </Text>
                </Pressable>
              </View>
            </View>
          )}

          {filteredListings.length === 0 && (
            <View
              style={[styles.mapEmptyOverlay, { paddingTop: contentTopOffset }]}
              pointerEvents="box-none"
            >
              <View
                style={[
                  styles.mapEmptyCard,
                  { backgroundColor: colors.surface, borderColor: colors.border },
                ]}
              >
                {/* Scrolls only when large text makes it taller than the
                    space between the filters and the List button. */}
                <ScrollView style={styles.mapEmptyScroll} alwaysBounceVertical={false}>
                  <PlaceholderScreen {...emptyState} inline />
                </ScrollView>
              </View>
            </View>
          )}
        </>
      ) : filteredListings.length === 0 ? (
        <ScrollView
          contentContainerStyle={[styles.listEmptyContainer, { paddingTop: listTopOffset }]}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={handleRefresh}
              tintColor={colors.accent}
              progressViewOffset={listTopOffset}
            />
          }
        >
          <PlaceholderScreen {...emptyState} inline />
        </ScrollView>
      ) : (
        <FlatList
          data={filteredListings}
          keyExtractor={(item) => item.id}
          contentContainerStyle={[
            styles.listContent,
            { paddingTop: listTopOffset },
          ]}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={handleRefresh}
              tintColor={colors.accent}
              // Without the offset the spinner sits behind the floating header.
              progressViewOffset={listTopOffset}
            />
          }
          // filteredListings is already sorted featured-first — this just
          // labels that leading run, right under the filter row above.
          ListHeaderComponent={
            BOOST_PURCHASES_ENABLED && filteredListings[0]?.isFeatured ? (
              <View style={styles.featuredSectionHeader}>
                <Ionicons name="star" size={14} color={FEATURED_GOLD} />
                <Text style={[styles.featuredSectionHeaderText, { color: FEATURED_GOLD }]}>
                  {t('featuredLabel')}
                </Text>
              </View>
            ) : null
          }
          renderItem={({ item }) => (
            <ListingCard listing={item} onPress={() => openDetail(item.id)} />
          )}
        />
      )}


      {/* Floating pills over the map. Over the list the whole thing —
          search, segment and the Filters button — becomes one opaque header,
          so nothing scrolls through or behind it, and the list starts
          immediately below with no band of empty background. */}
      <View
        style={[styles.topBar, { top: viewMode === 'list' ? 0 : insets.top + 12 }]}
        onLayout={(event) => setTopBarHeight(event.nativeEvent.layout.height)}
      >
        <View
          style={
            viewMode === 'list' && [
              styles.listHeaderSolid,
              { backgroundColor: colors.background, paddingTop: insets.top + 12 },
            ]
          }
          onLayout={(event) => setListHeaderHeight(event.nativeEvent.layout.height)}
        >
        <SearchBar
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder={t('searchListingsPlaceholder')}
          colors={colors}
          style={styles.searchBar}
        />

        <View style={[styles.segmentRow, { backgroundColor: colors.surface }]}>
          {LISTING_TYPES.map((type) => {
            const active = listingType === type;
            return (
              <Pressable
                key={type}
                style={({ pressed }) => [
                  styles.segment,
                  active && { backgroundColor: colors.accent },
                  pressed && pressedStyle,
                ]}
                onPress={() => handleListingTypeChange(type)}
                accessibilityRole="tab"
                accessibilityLabel={t(LISTING_TYPE_LABEL_KEYS[type])}
                accessibilityState={{ selected: active }}
                testID={`listing-type-${type}`}
              >
                <Text
                  style={[
                    styles.segmentText,
                    { color: active ? colors.accentText : colors.text },
                  ]}
                >
                  {t(LISTING_TYPE_LABEL_KEYS[type])}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {/* One button instead of a row of pills. The pills scrolled
            horizontally, which hid whichever filters didn't fit — worst in
            Arabic, where the row starts at the right and the overflow falls
            off the left edge — and they took a third of the map with them.
            Everything now lives behind this, the way a marketplace app's
            filter button works. */}
        <View style={styles.filtersRow}>
        <View
          style={[
            styles.filtersButtonSurface,
            { borderColor: filterAccent, backgroundColor: colors.surface },
          ]}
        >
        <Pressable
          onPress={() => setFilterSheetVisible(true)}
          style={({ pressed }) => [styles.filtersButton, pressed && { opacity: 0.6 }]}
          accessibilityRole="button"
          accessibilityLabel={t('filtersLabel')}
          testID="filters-button"
        >
          <Ionicons name="options-outline" size={16} color={filterAccent} />
          <Text style={[styles.filtersButtonText, { color: filterAccent }]}>
            {t('filtersLabel')}
          </Text>
          {activeFilterCount > 0 && (
            <View style={[styles.filterCountBadge, { backgroundColor: colors.accent }]}>
              <Text style={[styles.filterCountText, { color: colors.accentText }]}>
                {activeFilterCount}
              </Text>
            </View>
          )}
        </Pressable>
        </View>
        {/* Only while something is filtered — the same moment the count badge
            appears. Shown all the time it would be a button that does nothing
            most of the time, crowding the bar. Same clearAllFilters as the
            sheet's footer and the empty-state card, so all three reset
            exactly the same things. */}
        {activeFilterCount > 0 && (
          <View
            style={[
              styles.filtersButtonSurface,
              { borderColor: colors.border, backgroundColor: colors.surface },
            ]}
          >
            <Pressable
              onPress={clearAllFilters}
              style={({ pressed }) => [styles.filtersButton, pressed && { opacity: 0.6 }]}
              accessibilityRole="button"
              accessibilityLabel={t('clearFiltersButton')}
              testID="clear-filters-button"
            >
              <Ionicons name="close" size={16} color={colors.textMuted} />
              <Text style={[styles.filtersButtonText, { color: colors.textMuted }]}>
                {t('clearFilter')}
              </Text>
            </Pressable>
          </View>
        )}
        </View>
        </View>


        {/* One modal, several pages. Each facet used to be its own Modal
            opened from this one, so a facet tap had to close the sheet and
            open another modal — visibly: sheet out, map for a beat, picker
            in. Swapping this sheet's own content instead makes that a page
            change with nothing to unmount, so it lands instantly, and it
            makes stacking two modals structurally impossible rather than
            merely avoided. */}
        <Modal
          visible={filterSheetVisible}
          transparent
          // No animation at all: the slide dragged the dimmed backdrop up
          // with the card, so the whole screen visibly swept into place.
          animationType="none"
          // Android back steps out one page, like the sheet's own back arrow.
          onRequestClose={sheetPage !== 'menu' ? goBackInSheet : closeFilterSheet}
          statusBarTranslucent
          navigationBarTranslucent
        >
          <Pressable
            style={[styles.pickerModalBackdrop, { backgroundColor: colors.backdrop }]}
            onPress={closeFilterSheet}
          >
            <Pressable
              style={[styles.filterSheetCard, { backgroundColor: colors.surface }]}
              onPress={() => {}}
            >
              <ModalCloseButton
                onPress={closeFilterSheet}
                colors={colors}
                label={t('close')}
                isRTL={isRTL}
              />

              <View style={styles.sheetHeaderRow}>
                {sheetPage !== 'menu' && (
                  <Pressable
                    onPress={goBackInSheet}
                    hitSlop={10}
                    style={({ pressed }) => [styles.pickerModalBackButton, pressed && pressedStyle]}
                    accessibilityRole="button"
                    accessibilityLabel={t('back')}
                  >
                    <Ionicons
                      name={isRTL ? 'chevron-forward' : 'chevron-back'}
                      size={20}
                      color={filterAccent}
                    />
                  </Pressable>
                )}
                <Text
                  style={[
                    styles.pickerModalTitle,
                    styles.filterSheetTitle,
                    { color: colors.heading, borderBottomColor: colors.border },
                  ]}
                >
                  {sheetTitle}
                </Text>
              </View>

              <ScrollView scrollEnabled={sheetScrollEnabled}>
                {sheetPage === 'menu' && (
                  <>
                    <FilterFacetRow
                      label={t('propertyTypeLabel')}
                      value={selectedPropertyTypes.length > 0 ? propertyTypeSummary : t('allFilter')}
                      active={selectedPropertyTypes.length > 0}
                      colors={colors}
                      filterAccent={filterAccent}
                      isRTL={isRTL}
                      onPress={() => setSheetPage('propertyType')}
                    />
                    <FilterFacetRow
                      label={t('cityLabel')}
                      value={cityFilter === 'all' ? t('allCitiesFilter') : locationSummary}
                      active={cityFilter !== 'all'}
                      colors={colors}
                      filterAccent={filterAccent}
                      isRTL={isRTL}
                      onPress={() => {
                        setLocationFilterStep(cityFilter !== 'all' ? 'district' : 'city');
                        setSheetPage('location');
                      }}
                    />
                    <FilterFacetRow
                      label={t('priceFilterLabel')}
                      value={
                        minPrice > priceRange.min || maxPrice < priceRange.max ? priceSummary : t('allFilter')
                      }
                      active={minPrice > priceRange.min || maxPrice < priceRange.max}
                      colors={colors}
                      filterAccent={filterAccent}
                      isRTL={isRTL}
                      onPress={() => setSheetPage('price')}
                      last={!showAudienceFilter && viewMode !== 'list'}
                    />
                    {showAudienceFilter && (
                      <FilterFacetRow
                        label={t('audienceLabel')}
                        value={
                          audienceFilter === 'all'
                            ? t('allFilter')
                            : t(AUDIENCE_LABEL_KEYS[audienceFilter])
                        }
                        active={audienceFilter !== 'all'}
                        colors={colors}
                        filterAccent={filterAccent}
                        isRTL={isRTL}
                        onPress={() => setSheetPage('audience')}
                        last={viewMode !== 'list'}
                      />
                    )}
                    {/* Map pin order isn't meaningful, so sorting is list-only. */}
                    {viewMode === 'list' && (
                      <FilterFacetRow
                        label={t('sortLabel')}
                        value={sortSummary}
                        active={sortBy !== 'featured'}
                        colors={colors}
                        filterAccent={filterAccent}
                        isRTL={isRTL}
                        onPress={() => setSheetPage('sort')}
                        last
                      />
                    )}
                  </>
                )}

                {sheetPage === 'propertyType' &&
                  // Sale-only types are absent under Rent rather than
                  // greyed out — an option that can never match anything is
                  // noise, not information. handleListingTypeChange already
                  // clears the selection when the purpose changes, so there
                  // is no stale filter left pointing at a hidden type.
                  ['all', ...propertyTypesForListingType(listingType)].map((type) => {
                    const active =
                      type === 'all'
                        ? selectedPropertyTypes.length === 0
                        : selectedPropertyTypes.includes(type);
                    const label =
                      type === 'all' ? t('allFilter') : t(PROPERTY_TYPE_LABEL_KEYS[type]);
                    return (
                      <OptionRow
                        key={type}
                        label={label}
                        active={active}
                        colors={colors}
                        filterAccent={filterAccent}
                        onPress={() => {
                          if (type === 'all') {
                            setSelectedPropertyTypes([]);
                            return;
                          }
                          setSelectedPropertyTypes((previous) =>
                            previous.includes(type)
                              ? previous.filter((value) => value !== type)
                              : [...previous, type]
                          );
                        }}
                      />
                    );
                  })}

                {sheetPage === 'location' &&
                  (locationFilterStep === 'city'
                    ? ['all', ...sortedCities.map((item) => item.key)].map((key) => {
                        // "All cities" never renders as pre-checked — it's the
                        // default absence of a choice, not something the user
                        // actively picked.
                        const active = key !== 'all' && cityFilter === key;
                        const label =
                          key === 'all'
                            ? t('allCitiesFilter')
                            : t(CITIES.find((item) => item.key === key).labelKey);
                        return (
                          <OptionRow
                            key={key}
                            label={label}
                            active={active}
                            colors={colors}
                            filterAccent={filterAccent}
                            onPress={() => handleCityFilterChange(key)}
                          />
                        );
                      })
                    : ['all', ...districtsForCityFilter.map((item) => item.key)].map((key) => {
                        const active = districtFilter === key;
                        const label =
                          key === 'all'
                            ? t('allFilter')
                            : t(DISTRICTS.find((item) => item.key === key).labelKey);
                        return (
                          <OptionRow
                            key={key}
                            label={label}
                            active={active}
                            colors={colors}
                            filterAccent={filterAccent}
                            onPress={() => handleDistrictFilterChange(key)}
                          />
                        );
                      }))}

                {sheetPage === 'price' && (
                  <PriceRangeSection
                    minPrice={minPrice}
                    maxPrice={maxPrice}
                    range={priceRange}
                    onApply={(nextMin, nextMax) => {
                      setMinPrice(nextMin);
                      setMaxPrice(nextMax);
                      setSheetPage('menu');
                    }}
                    onDragStart={() => setSheetScrollEnabled(false)}
                    onDragEnd={() => setSheetScrollEnabled(true)}
                    colors={colors}
                    t={t}
                  />
                )}

                {sheetPage === 'audience' &&
                  ['all', ...AUDIENCE_OPTIONS].map((option) => (
                    <OptionRow
                      key={option}
                      label={option === 'all' ? t('allFilter') : t(AUDIENCE_LABEL_KEYS[option])}
                      active={audienceFilter === option}
                      colors={colors}
                      filterAccent={filterAccent}
                      onPress={() => {
                        setAudienceFilter(option);
                        setSheetPage('menu');
                      }}
                    />
                  ))}

                {sheetPage === 'sort' &&
                  SORT_OPTIONS.map((option) => (
                    <OptionRow
                      key={option}
                      label={t(SORT_LABEL_KEYS[option])}
                      active={sortBy === option}
                      colors={colors}
                      filterAccent={filterAccent}
                      onPress={() => {
                        setSortBy(option);
                        setSheetPage('menu');
                      }}
                    />
                  ))}
              </ScrollView>

              {sheetPage === 'menu' ? (
                <View style={styles.filterSheetFooter}>
                  <Pressable
                    style={({ pressed }) => [
                      styles.priceClearButton,
                      { borderColor: colors.inputBorder },
                      pressed && pressedStyle,
                    ]}
                    onPress={clearAllFilters}
                    disabled={activeFilterCount === 0}
                  >
                    <Text
                      style={[
                        styles.priceClearButtonText,
                        { color: activeFilterCount === 0 ? colors.disabled : colors.textMuted },
                      ]}
                    >
                      {t('clearFilter')}
                    </Text>
                  </Pressable>
                  <Pressable
                    style={({ pressed }) => [
                      styles.priceApplyButton,
                      { backgroundColor: colors.accent },
                      pressed && pressedStyle,
                    ]}
                    onPress={closeFilterSheet}
                  >
                    <Text style={[styles.priceApplyButtonText, { color: colors.accentText }]}>
                      {t('showResults')}
                    </Text>
                  </Pressable>
                </View>
              ) : (
                // Price commits from its own button (it has a draft to hold);
                // every other page commits on tap, so this is just "done".
                sheetPage !== 'price' && (
                  <View style={styles.filterSheetFooter}>
                    <Pressable
                      style={({ pressed }) => [
                        styles.priceApplyButton,
                        { backgroundColor: colors.accent },
                        pressed && pressedStyle,
                      ]}
                      onPress={() => setSheetPage('menu')}
                    >
                      <Text style={[styles.priceApplyButtonText, { color: colors.accentText }]}>
                        {t('applyFilter')}
                      </Text>
                    </Pressable>
                  </View>
                )
              )}
            </Pressable>
          </Pressable>
        </Modal>

      </View>

      {viewMode === 'map' && selectedListing && (
        <View style={styles.floatingCard}>
          <ListingCard listing={selectedListing} onPress={() => openDetail(selectedListing.id)} />
        </View>
      )}

      {/* Hidden while a pin's own preview card is showing (above) — the two
          would otherwise occupy the same space near the bottom of the map. */}
      {featuredCarouselVisible && (
        <FlatList
          ref={featuredListRef}
          horizontal
          data={featuredLoopData}
          keyExtractor={(item, index) => `${item.id}-${index}`}
          showsHorizontalScrollIndicator={false}
          style={styles.featuredCarousel}
          contentContainerStyle={styles.featuredCarouselContent}
          getItemLayout={(_, index) => ({
            length: FEATURED_CARD_WIDTH + FEATURED_CARD_GAP,
            offset: (FEATURED_CARD_WIDTH + FEATURED_CARD_GAP) * index,
            index,
          })}
          // The one signal that this specific native instance has actually
          // measured its content and it's now safe to call scrollToOffset
          // against it — see featuredCarouselReadyRef above.
          onContentSizeChange={() => {
            featuredCarouselReadyRef.current = true;
          }}
          // Paused for the whole touch, not just a confirmed drag/scroll —
          // see featuredDraggingRef above for why a tap needs this too.
          onTouchStart={() => {
            featuredDraggingRef.current = true;
          }}
          onTouchEnd={() => {
            featuredDraggingRef.current = false;
          }}
          onTouchCancel={() => {
            featuredDraggingRef.current = false;
          }}
          onMomentumScrollEnd={(event) => {
            normalizeFeaturedScroll(event.nativeEvent.contentOffset.x);
          }}
          onScrollEndDrag={(event) => {
            normalizeFeaturedScroll(event.nativeEvent.contentOffset.x);
          }}
          renderItem={({ item }) => (
            <Pressable
              style={({ pressed }) => [styles.featuredMiniCard, pressed && pressedStyle]}
              onPress={() => openDetail(item.id)}
            >
              <Animated.View
                style={[
                  styles.featuredMiniCardInner,
                  { backgroundColor: colors.surface, opacity: featuredFlashAnim },
                ]}
              >
                {item.images?.[0] ? (
                  <Image source={{ uri: item.images[0] }} style={styles.featuredMiniImage} />
                ) : (
                  <View style={[styles.featuredMiniImage, { backgroundColor: colors.border }]} />
                )}
                <View style={styles.featuredMiniBadge}>
                  <Ionicons name="star" size={10} color="#fff" />
                  <Text style={styles.featuredMiniBadgeText}>{t('featuredLabel')}</Text>
                </View>
                <Text style={[styles.featuredMiniPrice, { color: colors.text }]} numberOfLines={1}>
                  {item.price.toLocaleString('en-US')} {t('priceCurrency')}
                </Text>
              </Animated.View>
            </Pressable>
          )}
        />
      )}

      <View style={styles.fab}>
      <Pressable
        style={({ pressed }) => [styles.fabInner, pressed && pressedStyle]}
        onPress={toggleViewMode}
        accessibilityRole="button"
        accessibilityLabel={viewMode === 'map' ? t('showList') : t('showMap')}
        // The testID encodes what the button *does next*, not just what it is,
        // so a Maestro flow can put the screen in a known view mode
        // (tapOn: map-list-toggle-to-list) instead of blind-toggling and
        // inheriting whatever mode the previous flow left behind.
        testID={viewMode === 'map' ? 'map-list-toggle-to-list' : 'map-list-toggle-to-map'}
      >
        <Ionicons name={viewMode === 'map' ? 'list' : 'map'} size={18} color="#fff" />
        <Text style={styles.fabText}>{viewMode === 'map' ? t('showList') : t('showMap')}</Text>
      </Pressable>
      </View>

      <PermissionPrimer
        visible={locationPrimerVisible}
        icon="location-outline"
        title={t('locationPrimerTitle')}
        message={t('locationPrimerMessage')}
        confirmLabel={t('locationPrimerAllow')}
        onConfirm={handleAllowLocation}
        onDismiss={handleDeclineLocation}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  listContent: {
    padding: 12,
    gap: 10,
    // Clears the floating map/list toggle (bottom: 30 plus its own height)
    // and the tab bar under it — without this the last card is unreadable
    // behind the button.
    paddingBottom: 120,
  },
  featuredSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 6,
    marginStart: 4,
  },
  featuredSectionHeaderText: {
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  mapAreaBanner: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  mapAreaBannerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    // Back to shrinking around its text now that the message is short
    // enough for one line. Stretched, it left a band of empty card beyond
    // the end of the sentence.
    maxWidth: '100%',
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 9,
    paddingHorizontal: 14,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  mapAreaBannerText: { flexShrink: 1, fontSize: 13, fontWeight: '600' },
  mapAreaBannerAction: { fontSize: 13, fontWeight: '800' },
  mapEmptyOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    // Clears the floating List button.
    paddingBottom: 100,
  },
  mapEmptyScroll: {
    flexGrow: 0,
  },
  mapEmptyCard: {
    flexShrink: 1,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 8,
    paddingHorizontal: 6,
    width: '100%',
    maxWidth: 360,
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  listEmptyContainer: {
    flexGrow: 1,
    justifyContent: 'center',
    // Same clearance as listContent, for the floating Map button.
    paddingBottom: 120,
  },
  topBar: {
    position: 'absolute',
    start: 16,
    end: 16,
  },
  // List view only: the search + segment block goes full-bleed and opaque.
  // Negative side margins cancel topBar's own inset so the fill reaches the
  // screen edges while the controls stay inset.
  listHeaderSolid: {
    marginHorizontal: -16,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  searchBar: {
    marginBottom: 10,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  segmentRow: {
    flexDirection: 'row',
    borderRadius: 12,
    padding: 4,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  segment: {
    flex: 1,
    paddingVertical: 10,
    alignItems: 'center',
    borderRadius: 9,
  },
  segmentText: {
    fontWeight: '700',
    fontSize: 14,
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
  // Bigger and underlined, so the sheet's title reads as a heading rather
  // than as another option in the list below it.
  pickerModalTitle: {
    fontSize: 19,
    fontWeight: '800',
    marginBottom: 10,
    paddingHorizontal: 8,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    // Shrinks to its own width and sits at the writing-direction start, so
    // the heading lands under the same edge as the rows beneath it.
    alignSelf: 'flex-start',
  },
  // Rounded on all four corners and floating clear of the screen edge. With
  // only the top corners rounded it read as a slab someone had chopped the
  // bottom off — a bottom sheet needs to actually reach the bottom edge to
  // look intentional, and this one sits inside the backdrop's padding.
  filterSheetCard: {
    borderRadius: 22,
    padding: 16,
    paddingTop: 40,
    paddingBottom: 20,
    maxHeight: '80%',
    marginTop: 'auto',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  filterSheetTitle: {
    marginBottom: 4,
  },
  sheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  filterSheetFooter: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 18,
  },
  facetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 16,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  facetRowLast: {
    borderBottomWidth: 0,
  },
  // See SettingsScreen's rowTextBlock: 'flex-start' is the writing-direction
  // start and resolves the same on both platforms, where textAlign didn't.
  facetTextBlock: {
    flex: 1,
    gap: 3,
    alignItems: 'flex-start',
  },
  facetLabel: {
    fontSize: 15,
    fontWeight: '700',
  },
  facetValue: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  // Wrapper owns the pill shape and the surface; the Pressable inside owns
  // the row layout and the touch target.
  filtersRow: {
    // The segment row above has no bottom margin of its own, so this is what
    // keeps the buttons off it.
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 8,
  },
  filtersButtonSurface: {
    borderWidth: 1,
    borderRadius: 20,
    overflow: 'hidden',
  },
  filtersButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  filtersButtonText: {
    fontSize: 14,
    fontWeight: '700',
  },
  filterCountBadge: {
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterCountText: {
    fontSize: 12,
    fontWeight: '800',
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
  priceValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 8,
  },
  priceValueText: {
    fontSize: 16,
    fontWeight: '700',
  },
  priceInputSeparator: {
    fontSize: 15,
  },
  priceSliderWrap: {
    alignItems: 'center',
    marginTop: 12,
    marginBottom: 16,
  },
  priceSliderContainer: {
    height: 40,
  },
  priceSliderTrack: {
    height: 4,
    borderRadius: 2,
  },
  priceButtonRow: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 8,
  },
  priceClearButton: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  priceClearButtonText: {
    fontWeight: '600',
    fontSize: 14,
  },
  // Row variant: shares a line with the Clear button, hence flex:1.
  priceApplyButton: {
    flex: 1,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  // Column variant, for a modal where the button is the only thing under a
  // scrolling list. The row variant's flex:1 collapses to a few pixels here —
  // in a column it means "share the leftover height with the ScrollView", and
  // the ScrollView takes all of it. That rendered as a thin blue bar with the
  // label clipped out of existence.
  modalApplyButton: {
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 12,
  },
  priceApplyButtonText: {
    fontWeight: '700',
    fontSize: 14,
  },
  floatingCard: {
    position: 'absolute',
    bottom: 100,
    start: 16,
    end: 16,
    gap: 8,
  },
  // Sits above the map/list toggle FAB, which stays at its normal fixed
  // position right at the bottom of the screen.
  featuredCarousel: {
    position: 'absolute',
    bottom: 86,
    start: 16,
    end: 16,
  },
  featuredCarouselContent: {
    gap: FEATURED_CARD_GAP,
    paddingEnd: FEATURED_CARD_GAP,
  },
  featuredMiniCard: {
    width: FEATURED_CARD_WIDTH,
    borderRadius: 14,
    shadowColor: FEATURED_GOLD,
    shadowOpacity: 0.4,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  // Separate from featuredMiniCard so only this (photo/badge/price) pulses —
  // the shadow above stays constant instead of flickering with it.
  featuredMiniCardInner: {
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: FEATURED_GOLD,
  },
  featuredMiniImage: {
    width: '100%',
    height: 72,
  },
  featuredMiniBadge: {
    position: 'absolute',
    top: 6,
    start: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 8,
    paddingHorizontal: 6,
    paddingVertical: 3,
    backgroundColor: FEATURED_GOLD,
  },
  featuredMiniBadgeText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  featuredMiniPrice: {
    fontSize: 13,
    fontWeight: '800',
    padding: 7,
  },
  // The wrapper owns the shape and the surface; the inner Pressable owns the
  // row layout and the touch target.
  fab: {
    position: 'absolute',
    bottom: 30,
    alignSelf: 'center',
    backgroundColor: '#1a1a1a',
    borderRadius: 24,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  fabInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  fabText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 14,
  },
});
