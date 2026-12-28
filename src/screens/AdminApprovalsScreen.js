import { useState } from 'react';
import { Alert, FlatList, I18nManager, Pressable, RefreshControl, StyleSheet, View } from 'react-native';
import Text from '../components/Text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useAppContext } from '../context/AppContext';
import ListingCard from '../components/ListingCard';
import PlaceholderScreen from '../components/PlaceholderScreen';
import LoadingView from '../components/LoadingView';
import StatusScreen from '../components/StatusScreen';
import { friendlyErrorMessage } from '../utils/friendlyError';
import SearchBar from '../components/SearchBar';
import { useT } from '../i18n/useT';
import { useThemeColors } from '../theme/useThemeColors';
import { WHATSAPP_GREEN } from '../theme/colors';
import { callAgent, whatsappAgent } from '../utils/contactActions';
import { pressedStyle } from '../theme/press';

export default function AdminApprovalsScreen({ navigation }) {
  const {
    listings,
    agents,
    reports,
    approveListing,
    rejectListing,
    deleteListing,
    dataLoading,
    dataErrors,
    fetchListings,
    language,
  } = useAppContext();
  const t = useT();
  const colors = useThemeColors();
  // 'left' is the reading start in both languages: iOS swaps left/right under an
  // RTL layout and Android treats 'left' as the paragraph start, so Arabic text
  // lands on the right. isRTL ? 'right' : 'left' comes out backwards on both —
  // see the RTL note in CLAUDE.md. (TextInputs follow different rules.)
  const rtlText = { textAlign: 'left' };
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const matchesSearch = (listing) => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return true;
    if (listing.title.toLowerCase().includes(query)) return true;
    if (listing.agentPhone?.toLowerCase().includes(query)) return true;
    const agent = agents.find(
      (item) => item.phone === listing.agentId || item.phone === listing.agentPhone
    );
    return agent?.name?.toLowerCase().includes(query) ?? false;
  };

  // Plain chronological order (listings already arrives newest-first from
  // fetchListings) — not grouped by status. Admin wants to review in the
  // order things actually came in, regardless of pending/approved/rejected.
  const sortedListings = listings.filter(matchesSearch);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await fetchListings();
    } finally {
      setRefreshing(false);
    }
  };

  const handleWhatsapp = (listing) => {
    const message = t('adminContactMessageTemplate').replace('{title}', listing.title);
    whatsappAgent(listing.agentPhone, message);
  };

  const handleDelete = (listing) => {
    Alert.alert(
      t('deleteListingConfirmTitle'),
      t('deleteListingConfirmMessage').replace('{title}', listing.title),
      [
        { text: t('cancel'), style: 'cancel' },
        {
          text: t('delete'),
          style: 'destructive',
          onPress: async () => {
            try {
              await deleteListing(listing.id);
            } catch (error) {
              console.warn('admin deleteListing failed', error);
              Alert.alert(t('errorGenericTitle'), friendlyErrorMessage(error, t));
            }
          },
        },
      ]
    );
  };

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
    <SafeAreaView edges={['top']} style={[styles.container, { backgroundColor: colors.background }]}>
      <Text style={[styles.heading, rtlText, { color: colors.heading }]}>{t('adminHeading')}</Text>

      <Pressable
        style={({ pressed }) => [
          styles.agentsLink,
          { backgroundColor: colors.surface, borderColor: colors.border },
          pressed && pressedStyle,
        ]}
        onPress={() => navigation.navigate('AdminAgents')}
      >
        <Text style={[styles.agentsLinkText, { color: colors.text }]}>
          {t('registeredAgentsTitle')} ({agents.length})
        </Text>
        <Ionicons
          name={I18nManager.isRTL ? 'chevron-back' : 'chevron-forward'}
          size={18}
          color={colors.textMuted}
        />
      </Pressable>

      {/* Open count, not total — a screen full of already-resolved reports
          isn't what needs surfacing here at a glance. */}
      <Pressable
        style={({ pressed }) => [
          styles.agentsLink,
          { backgroundColor: colors.surface, borderColor: colors.border },
          pressed && pressedStyle,
        ]}
        onPress={() => navigation.navigate('AdminReports')}
      >
        <Text style={[styles.agentsLinkText, { color: colors.text }]}>
          {t('reportsTitle')} ({reports.filter((item) => item.status === 'open').length})
        </Text>
        <Ionicons
          name={I18nManager.isRTL ? 'chevron-back' : 'chevron-forward'}
          size={18}
          color={colors.textMuted}
        />
      </Pressable>

      {listings.length > 0 && (
        <SearchBar
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder={t('searchAdminPlaceholder')}
          colors={colors}
          style={styles.searchBar}
        />
      )}

      {listings.length === 0 ? (
        <PlaceholderScreen
          icon="shield-checkmark-outline"
          title={t('approvalsEmptyTitle')}
          subtitle={t('approvalsEmptySubtitle')}
        />
      ) : sortedListings.length === 0 ? (
        <PlaceholderScreen title={t('noSearchResultsTitle')} subtitle={t('noSearchResultsSubtitle')} />
      ) : (
        <FlatList
          data={sortedListings}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={colors.accent} />
          }
          renderItem={({ item }) => (
            <View style={styles.row}>
              <ListingCard
                listing={item}
                showStatus
                onPress={() => navigation.navigate('ListingDetail', { listingId: item.id })}
              />

              {(() => {
                const seller = agents.find(
                  (agent) => agent.phone === item.agentId || agent.phone === item.agentPhone
                );
                return (
                  <Text style={[styles.sellerLabel, rtlText, { color: colors.textMuted }]} numberOfLines={1}>
                    {t('listedByLabel')} {seller?.name ?? item.agentPhone}
                  </Text>
                );
              })()}

              {item.status === 'pending' && (
                <View style={styles.actions}>
                  <Pressable
                    style={({ pressed }) => [
                      styles.actionButton,
                      { backgroundColor: colors.accent },
                      pressed && pressedStyle,
                    ]}
                    onPress={async () => {
                      try {
                        await approveListing(item.id);
                      } catch (error) {
                        console.warn('approveListing failed', error);
                        Alert.alert(t('errorGenericTitle'), friendlyErrorMessage(error, t));
                      }
                    }}
                  >
                    <Text style={[styles.actionText, { color: colors.accentText }]}>
                      {t('approve')}
                    </Text>
                  </Pressable>
                  <Pressable
                    style={({ pressed }) => [
                      styles.actionButton,
                      { backgroundColor: colors.danger },
                      pressed && pressedStyle,
                    ]}
                    onPress={async () => {
                      try {
                        await rejectListing(item.id);
                      } catch (error) {
                        console.warn('rejectListing failed', error);
                        Alert.alert(t('errorGenericTitle'), friendlyErrorMessage(error, t));
                      }
                    }}
                  >
                    <Text style={[styles.actionText, { color: colors.accentText }]}>
                      {t('reject')}
                    </Text>
                  </Pressable>
                </View>
              )}

              <View style={styles.actions}>
                <Pressable
                  style={({ pressed }) => [
                    styles.iconButton,
                    { backgroundColor: colors.surface, borderColor: colors.border },
                    pressed && pressedStyle,
                  ]}
                  onPress={() => callAgent(item.agentPhone)}
                >
                  <Ionicons name="call" size={16} color={colors.text} />
                  <Text style={[styles.iconButtonText, { color: colors.text }]}>{t('callButton')}</Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [
                    styles.iconButton,
                    { backgroundColor: colors.surface, borderColor: WHATSAPP_GREEN },
                    pressed && pressedStyle,
                  ]}
                  onPress={() => handleWhatsapp(item)}
                >
                  <Ionicons name="logo-whatsapp" size={16} color={WHATSAPP_GREEN} />
                  <Text style={[styles.iconButtonText, { color: WHATSAPP_GREEN }]}>
                    {t('whatsappButton')}
                  </Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [
                    styles.iconButton,
                    { backgroundColor: colors.surface, borderColor: colors.danger },
                    pressed && pressedStyle,
                  ]}
                  onPress={() => handleDelete(item)}
                >
                  <Ionicons name="trash" size={16} color={colors.danger} />
                  <Text style={[styles.iconButtonText, { color: colors.danger }]}>{t('delete')}</Text>
                </Pressable>
              </View>
            </View>
          )}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  heading: {
    fontSize: 20,
    fontWeight: '700',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 4,
  },
  agentsLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: 16,
    marginTop: 8,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  agentsLinkText: {
    fontSize: 14,
    fontWeight: '600',
  },
  searchBar: {
    marginHorizontal: 16,
    marginTop: 12,
  },
  listContent: {
    padding: 12,
    gap: 14,
  },
  row: {
    gap: 8,
  },
  sellerLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: -4,
  },
  actions: {
    flexDirection: 'row',
    gap: 8,
  },
  actionButton: {
    flex: 1,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },
  actionText: {
    fontWeight: '700',
  },
  iconButton: {
    flex: 1,
    flexDirection: 'row',
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  iconButtonText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
