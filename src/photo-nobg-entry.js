import { removeBackground } from '@imgly/background-removal';

// scripts/build.mjs replaces this with the pinned CDN directory for the installed package.
const DEFAULT_PUBLIC_PATH = __NOBG_PUBLIC_PATH__;

export async function removePhotoBackground(blob, { onProgress, publicPath } = {}) {
  return removeBackground(blob, {
    model: 'isnet_quint8',
    device: 'cpu',
    proxyToWorker: false,
    progress: onProgress,
    publicPath: publicPath || DEFAULT_PUBLIC_PATH,
  });
}
