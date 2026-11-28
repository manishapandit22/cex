import { useConnection } from '@/stores/connection';
import { ApiClient } from './api';
import { originOf } from './urls';
import { WsClient } from './ws';

/** Where the gateway and the WebSocket server live. Empty API origin means "same origin" (a reverse proxy). */
export const API_URL = originOf(process.env.NEXT_PUBLIC_API_URL, '/api/v1', '');
export const WS_URL = originOf(process.env.NEXT_PUBLIC_WS_URL, '/ws', 'ws://localhost:8080');

let signOutHandler: (() => void) | undefined;
/** Registered by the auth store so a refresh that fails anywhere ends the session in one place. */
export function onSessionLost(handler: () => void): void {
  signOutHandler = handler;
}

export const api = new ApiClient({ baseUrl: API_URL, onSessionLost: () => signOutHandler?.() });

let socket: WsClient | undefined;
/** The one WebSocket client for the page. Created on first use in the browser. */
export function ws(): WsClient {
  socket ??= new WsClient({
    url: `${WS_URL}/ws`,
    getToken: () => api.getAccessToken(),
    onStatusChange: (status) => useConnection.getState().set({ status, stale: false }),
    onAuthError: () => {
      // The access token expired mid-connection: get a new one, then tell the socket.
      void api.refresh().then((ok) => { if (ok) socket?.reauth(); });
    },
  });
  return socket;
}
