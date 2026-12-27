import type { Channel } from '../types';
import { alternateChannelKeys, channelKey } from '../utils/channel';
import { StorageService } from './storage-service';

export function toggleChannelFavorite(channel: Channel): void {
  const key = channelKey(channel);
  const alternates = alternateChannelKeys(channel, key);
  if (alternates.length) {
    const favorites = StorageService.getFavorites();
    if (alternates.some(other => favorites.includes(other))) {
      StorageService.setFavorites(favorites.filter(item => item !== key && !alternates.includes(item)));
      return;
    }
  }
  StorageService.toggleFavorite(key);
}
