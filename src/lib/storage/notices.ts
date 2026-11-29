import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface NoticesState {
  /** Ids of the notices read on this device. */
  read: string[];
  markRead: (id: string) => void;
  /** Forgets the ids no longer in the published file. */
  prune: (published: string[]) => void;
}

export const useNoticesRead = create<NoticesState>()(
  persist(
    (set) => ({
      read: [],
      markRead: (id) =>
        set((s) => (s.read.includes(id) ? s : { read: [...s.read, id] })),
      prune: (published) =>
        set((s) => {
          const read = s.read.filter((id) => published.includes(id));
          return read.length === s.read.length ? s : { read };
        }),
    }),
    { name: 'spoticast.notices', version: 1 },
  ),
);
