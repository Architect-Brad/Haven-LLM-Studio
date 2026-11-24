import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  Alert,
  RefreshControl,
} from 'react-native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAppStore } from '../store/app-store';

type RootStackParamList = {
  Home: undefined;
  ServerDetail: { serverUrl: string };
  Settings: undefined;
  ModelBrowser: undefined;
};

type ModelBrowserScreenProps = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'ModelBrowser'>;
};

interface HFModel {
  id: string;
  modelId: string;
  author: string;
  downloads: number;
  likes: number;
  tags: string[];
  siblings: { rfilename: string }[];
}

interface GGUFFile {
  filename: string;
  size: number;
  repoId: string;
}

export default function ModelBrowserScreen({ navigation }: ModelBrowserScreenProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [models, setModels] = useState<HFModel[]>([]);
  const [selectedModel, setSelectedModel] = useState<HFModel | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);

  useEffect(() => {
    searchModels('llama');
  }, []);

  async function searchModels(query: string) {
    if (!query.trim()) return;

    setLoading(true);
    setSelectedModel(null);

    try {
      // HuggingFace API search
      const url = `https://huggingface.co/api/models?search=${encodeURIComponent(query + ' gguf')}&limit=20&sort=downloads&direction=-1`;
      const response = await fetch(url);

      if (!response.ok) {
        throw new Error(`API error: ${response.status}`);
      }

      const data = await response.json();
      setModels(data);
    } catch (error: any) {
      Alert.alert('Search Failed', error.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleRefresh() {
    setRefreshing(true);
    await searchModels(searchQuery || 'llama');
    setRefreshing(false);
  }

  function handleModelSelect(model: HFModel) {
    setSelectedModel(model);
  }

  async function handleDownloadFile(repoId: string, filename: string) {
    const key = `${repoId}/${filename}`;
    setDownloading(key);

    try {
      const client = useAppStore.getState().client;
      if (!client) {
        Alert.alert(
          'No Server Connected',
          'Connect to a Haven server in Settings before downloading a model.',
        );
        return;
      }

      const result = await client.downloadModel(repoId, filename);
      const savedTo = result.path ? `\nSaved to ${result.path}` : '';
      Alert.alert('Download Complete', `${filename} was downloaded${savedTo}`);
      await useAppStore.getState().refreshModels();
    } catch (error: any) {
      Alert.alert('Download Failed', describeDownloadError(error));
    } finally {
      setDownloading(null);
    }
  }

  function formatSize(bytes: number): string {
    if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`;
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(0)} MB`;
    return `${bytes} B`;
  }

  function getGGUFFiles(model: HFModel): GGUFFile[] {
    return model.siblings
      .filter(s => s.rfilename.endsWith('.gguf'))
      .map(s => ({
        filename: s.rfilename,
        size: 0, // Would need API call to get individual file sizes
        repoId: model.modelId,
      }));
  }

  function renderModel({ item }: { item: HFModel }) {
    const ggufCount = item.siblings.filter(s => s.rfilename.endsWith('.gguf')).length;

    return (
      <TouchableOpacity
        style={[
          styles.modelCard,
          selectedModel?.modelId === item.modelId && styles.modelCardSelected,
        ]}
        onPress={() => handleModelSelect(item)}
      >
        <View style={styles.modelHeader}>
          <Text style={styles.modelName} numberOfLines={1}>
            {item.modelId}
          </Text>
          <View style={styles.modelStats}>
            <Text style={styles.statText}>⬇ {formatDownloads(item.downloads)}</Text>
            <Text style={styles.statText}>❤ {item.likes}</Text>
          </View>
        </View>

        <Text style={styles.modelAuthor}>by {item.author}</Text>

        {ggufCount > 0 && (
          <View style={styles.ggufBadge}>
            <Text style={styles.ggufBadgeText}>{ggufCount} GGUF file{ggufCount > 1 ? 's' : ''}</Text>
          </View>
        )}
      </TouchableOpacity>
    );
  }

  function renderSelectedModel() {
    if (!selectedModel) return null;

    const ggufFiles = getGGUFFiles(selectedModel);

    if (ggufFiles.length === 0) {
      return (
        <View style={styles.selectedSection}>
          <Text style={styles.selectedTitle}>Selected Model</Text>
          <Text style={styles.selectedName}>{selectedModel.modelId}</Text>
          <Text style={styles.noFiles}>No GGUF files found</Text>
        </View>
      );
    }

    return (
      <View style={styles.selectedSection}>
        <Text style={styles.selectedTitle}>Selected Model</Text>
        <Text style={styles.selectedName}>{selectedModel.modelId}</Text>

        <Text style={styles.filesTitle}>GGUF Files</Text>

        {ggufFiles.map(file => (
          <View key={file.filename} style={styles.fileRow}>
            <View style={styles.fileInfo}>
              <Text style={styles.fileName} numberOfLines={1}>
                {file.filename}
              </Text>
              {file.size > 0 && (
                <Text style={styles.fileSize}>{formatSize(file.size)}</Text>
              )}
            </View>

            {downloading === `${selectedModel.modelId}/${file.filename}` ? (
              <View style={styles.downloadProgress}>
                <ActivityIndicator size="small" color="#0E1117" />
                <Text style={styles.progressText}>Downloading…</Text>
              </View>
            ) : (
              <TouchableOpacity
                style={styles.downloadButton}
                onPress={() => handleDownloadFile(selectedModel.modelId, file.filename)}
              >
                <Text style={styles.downloadButtonText}>↓</Text>
              </TouchableOpacity>
            )}
          </View>
        ))}
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* Search Bar */}
      <View style={styles.searchContainer}>
        <TextInput
          style={styles.searchInput}
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="Search models..."
          placeholderTextColor="#6B778B"
          onSubmitEditing={() => searchModels(searchQuery)}
          returnKeyType="search"
        />
        <TouchableOpacity
          style={styles.searchButton}
          onPress={() => searchModels(searchQuery)}
        >
          {loading ? (
            <ActivityIndicator size="small" color="#0E1117" />
          ) : (
            <Text style={styles.searchButtonText}>Search</Text>
          )}
        </TouchableOpacity>
      </View>

      {/* Selected Model Details */}
      {renderSelectedModel()}

      {/* Model List */}
      <FlatList
        data={models}
        renderItem={renderModel}
        keyExtractor={(item) => item.modelId}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor="#0E1117"
          />
        }
        ListEmptyComponent={
          <View style={styles.emptyContainer}>
            <Text style={styles.emptyTitle}>No Models Found</Text>
            <Text style={styles.emptyText}>
              Search for GGUF models on HuggingFace
            </Text>
          </View>
        }
      />
    </View>
  );
}

function describeDownloadError(error: any): string {
  if (!error) return 'Unknown error';

  if (!error.response) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return 'The server took too long to download the file. Check the server logs and try again.';
    }
    return 'Could not reach the Haven server. Check your network connection and the server URL in Settings.';
  }

  const data = error.response.data;
  const detail =
    data?.detail ?? data?.error ?? data?.message ?? error.message ?? 'Request failed';
  return typeof detail === 'string' ? detail : JSON.stringify(detail);
}

function formatDownloads(num: number): string {
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return num.toString();
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#D9DEE5',
  },
  searchContainer: {
    flexDirection: 'row',
    padding: 12,
    gap: 8,
    backgroundColor: '#E7ECF2',
    borderBottomWidth: 1,
    borderBottomColor: '#AFBAC8',
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: '#0E1117',
    backgroundColor: '#CED6E1',
    borderRadius: 8,
    padding: 12,
    borderWidth: 1,
    borderColor: '#AFBAC8',
  },
  searchButton: {
    backgroundColor: '#0E1117',
    borderRadius: 8,
    paddingHorizontal: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  searchButtonText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#fff',
  },
  selectedSection: {
    padding: 16,
    backgroundColor: '#E7ECF2',
    borderBottomWidth: 1,
    borderBottomColor: '#AFBAC8',
  },
  selectedTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: '#4B586A',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 8,
  },
  selectedName: {
    fontSize: 16,
    fontWeight: '600',
    color: '#0E1117',
    marginBottom: 12,
  },
  filesTitle: {
    fontSize: 14,
    fontWeight: '500',
    color: '#0E1117',
    marginBottom: 8,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    backgroundColor: '#CED6E1',
    borderRadius: 8,
    marginBottom: 8,
  },
  fileInfo: {
    flex: 1,
    marginRight: 12,
  },
  fileName: {
    fontSize: 14,
    color: '#0E1117',
  },
  fileSize: {
    fontSize: 12,
    color: '#4B586A',
    marginTop: 2,
  },
  downloadButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#0E1117',
    justifyContent: 'center',
    alignItems: 'center',
  },
  downloadButtonText: {
    fontSize: 20,
    color: '#fff',
    fontWeight: 'bold',
  },
  downloadProgress: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minWidth: 110,
    justifyContent: 'flex-end',
  },
  progressText: {
    fontSize: 12,
    color: '#0E1117',
  },
  noFiles: {
    fontSize: 14,
    color: '#4B586A',
    fontStyle: 'italic',
  },
  listContent: {
    padding: 12,
  },
  modelCard: {
    backgroundColor: '#E7ECF2',
    borderRadius: 12,
    padding: 16,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#AFBAC8',
  },
  modelCardSelected: {
    borderColor: '#0E1117',
    backgroundColor: 'rgba(88, 166, 255, 0.05)',
  },
  modelHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  modelName: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: '#0E1117',
  },
  modelStats: {
    flexDirection: 'row',
    gap: 12,
  },
  statText: {
    fontSize: 12,
    color: '#4B586A',
  },
  modelAuthor: {
    fontSize: 13,
    color: '#4B586A',
    marginBottom: 8,
  },
  ggufBadge: {
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(63, 185, 80, 0.15)',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  ggufBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#1B7A4B',
  },
  emptyContainer: {
    alignItems: 'center',
    marginTop: 64,
  },
  emptyTitle: {
    fontSize: 20,
    fontWeight: '600',
    color: '#0E1117',
    marginBottom: 8,
  },
  emptyText: {
    fontSize: 16,
    color: '#4B586A',
  },
});
