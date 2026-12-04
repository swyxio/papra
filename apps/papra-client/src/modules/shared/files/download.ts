import type { SavePickerWindow } from './parallel-download';
import { toast } from '@/modules/ui/components/sonner';
import { apiClient } from '../http/api-client';
import {
  downloadFileParallel,
  formatParallelProgress,
  formatTransferBytes,
  PARALLEL_DOWNLOAD_THRESHOLD,
  ParallelDownloadUnsupportedError,
  sanitizeDownloadFileName,
} from './parallel-download';

function isAbortError(error: unknown) {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

export async function downloadStoredFile({
  url,
  fileName,
  size,
}: {
  url: string;
  fileName: string;
  size: number;
}): Promise<'browser' | 'ready' | 'saved' | 'cancelled' | 'failed'> {
  if (size > PARALLEL_DOWNLOAD_THRESHOLD) {
    const picker = (window as SavePickerWindow).showSaveFilePicker;
    if (picker) {
      let handle;
      try {
        // Must open synchronously inside the user gesture before any await.
        handle = await picker.call(window, {
          suggestedName: sanitizeDownloadFileName(fileName),
        });
      } catch (error) {
        if (isAbortError(error)) return 'cancelled';
        downloadFile({ url, fileName });
        return 'browser';
      }

      const controller = new AbortController();
      const abortOnLeave = () => controller.abort();
      window.addEventListener('pagehide', abortOnLeave, { once: true });
      const toastId = `parallel-download:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      const cancelAction = {
        label: 'Cancel',
        onClick: () => controller.abort(),
      };
      toast.loading(`Downloading ${fileName}`, {
        id: toastId,
        description: 'Preparing parallel download…',
        action: cancelAction,
      });

      try {
        const result = await downloadFileParallel({
          url,
          handle,
          signal: controller.signal,
          onProgress: (progress) => {
            toast.loading(`Downloading ${fileName}`, {
              id: toastId,
              description: formatParallelProgress(progress),
              action: cancelAction,
            });
          },
        });
        toast.success(`Saved ${fileName}`, {
          id: toastId,
          description: formatTransferBytes(result.totalSize),
        });
        return 'saved';
      } catch (error) {
        if (error instanceof ParallelDownloadUnsupportedError) {
          toast.dismiss(toastId);
          downloadFile({ url, fileName });
          return 'browser';
        }
        if (controller.signal.aborted || isAbortError(error)) {
          toast.message(`Cancelled ${fileName}`, {
            id: toastId,
            description: 'Partial download discarded.',
          });
          return 'cancelled';
        }
        toast.error(`Could not download ${fileName}`, {
          id: toastId,
          description: error instanceof Error ? error.message : 'Network error.',
        });
        return 'failed';
      } finally {
        window.removeEventListener('pagehide', abortOnLeave);
      }
    }

    downloadFile({ url, fileName });
    return 'browser';
  }
  const blob = await apiClient<Blob, 'blob'>({ path: url, responseType: 'blob', retry: 0 });
  const objectUrl = URL.createObjectURL(blob);
  downloadFile({ url: objectUrl, fileName });
  setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
  return 'ready';
}

export function downloadFile({ url, fileName = 'file' }: { url: string; fileName?: string }) {
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
}

export function downloadTextFile({
  content,
  fileName = 'file.txt',
}: {
  content: string;
  fileName?: string;
}) {
  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  downloadFile({ url, fileName });
  URL.revokeObjectURL(url);
}
