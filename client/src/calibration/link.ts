import { onBeforeUnmount, ref } from 'vue';
import type { DspInstanceView, DspSettings, EqBand } from '@shared/dsp';
import type { SnapclientInstance } from '@shared/snapclientInstances';
import type { AlignmentChange } from '@shared/roomCalibration';

export type Output = Pick<SnapclientInstance, 'id' | 'name' | 'dsp'>;
export type MeasuredOutput = Pick<DspInstanceView, 'instanceId' | 'enabled' | 'settings'>;
export interface SharedOutput {
  id: string;
  name: string;
  clientId: string;
  supportsAlignment?: boolean;
}
export interface Change {
  id: string;
  before: DspSettings;
  bands: EqBand[];
  alignment?: AlignmentChange;
}
export type LinkRequest = { action: 'read'; ids: string[] } | { action: 'apply'; zones: Change[] };

export function managerOrigin(input: string) {
  const url = new URL(input);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.origin === location.origin
  )
    throw Error('badManager');
  return url.origin;
}

export function snapId(instance: SnapclientInstance) {
  const id = instance.hostId || instance.id;
  return instance.instanceNum === 1 ? id : id + '#' + instance.instanceNum;
}

// Each window calls only its own authenticated API. The channel is ephemeral,
// and the peer chooses which outputs to share before answering any requests.
export function useManagerLink() {
  const origin = ref('');
  const outputs = ref<(SharedOutput & { key: string })[]>([]);
  const problem = ref('');
  let popup: Window | null = null;
  let port: MessagePort | undefined;
  let poll: number | undefined;
  let cancel: (() => void) | undefined;

  function disconnect() {
    cancel?.();
    window.clearInterval(poll);
    port?.postMessage('disconnect');
    port?.close();
    port = undefined;
    popup = null;
    origin.value = '';
    outputs.value = [];
  }
  function connect(address: string) {
    disconnect();
    problem.value = '';
    try {
      origin.value = managerOrigin(address);
      popup = window.open(
        origin.value + '/client/calibration/link',
        '_blank',
        'popup,width=590,height=730',
      );
      if (!popup) throw Error('linkLost');
      poll = window.setInterval(() => {
        if (popup?.closed) {
          disconnect();
          problem.value = 'linkLost';
        }
      }, 1000);
    } catch {
      problem.value = origin.value ? 'linkLost' : 'badManager';
      disconnect();
    }
  }
  function hello(event: MessageEvent) {
    if (
      port ||
      !popup ||
      event.source !== popup ||
      event.origin !== origin.value ||
      event.data !== 'calibration-ready'
    )
      return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({ data }) => {
      if (port !== channel.port1) return;
      if (data === 'disconnect') return disconnect();
      if (
        outputs.value.length ||
        !Array.isArray(data) ||
        !data.length ||
        data.some(
          (item) => !item || !['id', 'name', 'clientId'].every((k) => typeof item[k] === 'string'),
        )
      )
        return;
      outputs.value = data.map(({ id, name, clientId, supportsAlignment }) => ({
        id,
        name,
        clientId,
        supportsAlignment: supportsAlignment === true,
        key: 'peer:' + origin.value + '/' + id,
      }));
    };
    popup.postMessage('calibration-link', origin.value, [channel.port2]);
  }
  window.addEventListener('message', hello);
  window.addEventListener('pagehide', disconnect);
  onBeforeUnmount(() => {
    window.removeEventListener('message', hello);
    window.removeEventListener('pagehide', disconnect);
    disconnect();
  });
  function request(body: LinkRequest, signal?: AbortSignal): Promise<MeasuredOutput[]> {
    return new Promise((resolve, reject) => {
      if (!port || cancel || signal?.aborted) return reject(Error('linkLost'));
      const { port1, port2 } = new MessageChannel();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        cancel = undefined;
        port1.close();
      };
      const stop = () => {
        cleanup();
        reject(Error('linkLost'));
      };
      cancel = stop;
      const timer = setTimeout(stop, body.action === 'read' ? 15000 : 180000);
      signal?.addEventListener('abort', stop, { once: true });
      port1.onmessage = ({ data }) => {
        cleanup();
        if (Array.isArray(data)) resolve(data);
        else reject(Error('peerFailed'));
      };
      if (body.action === 'apply') popup?.focus();
      port.postMessage(JSON.parse(JSON.stringify(body)), [port2]);
    });
  }
  return { origin, outputs, problem, connect, disconnect, request };
}
