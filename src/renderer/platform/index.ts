import { CHATBOX_BUILD_TARGET } from '@/variables'
import { reportBlobChange, subscribeBlobChanges, trackBlobWrite } from '../storage/blob-write-tracker'
import { createBlobHashStorage, fileIdentity } from '../sync/blob-hashes'
import DesktopPlatform from './desktop_platform'
import type { Platform } from './interfaces'
import MobilePlatform from './mobile_platform'
import TestPlatform from './test_platform'
import WebPlatform from './web_platform'

function initPlatform(): Platform {
  const platform = createPlatform()
  // Track every blob write at the platform boundary (parsers and remote code call
  // platform.setStoreBlob() directly, bypassing storage.setBlob()), so the
  // orphaned-blob cleanup can protect in-flight blobs whose durable references
  // are not persisted yet. See storage/blob-write-tracker.ts.
  const originalSetStoreBlob = platform.setStoreBlob.bind(platform)
  platform.setStoreBlob = (key: string, value: string) => {
    trackBlobWrite(key)
    return reportBlobChange(key, 'write', () => originalSetStoreBlob(key, value))
  }
  const originalDelStoreBlob = platform.delStoreBlob.bind(platform)
  platform.delStoreBlob = (key: string) => reportBlobChange(key, 'delete', () => originalDelStoreBlob(key))
  const resourceFiles = platform.resourceFiles
  if (resourceFiles) {
    platform.resourceFiles = {
      ...resourceFiles,
      async create(key) {
        const sink = await resourceFiles.create(key)
        return {
          write: (bytes) => sink.write(bytes),
          close: () => reportBlobChange(key, 'write', () => sink.close()),
          abort: () => sink.abort(),
        }
      },
    }
  }
  return platform
}

function createPlatform(): Platform {
  // 测试环境使用 TestPlatform
  if (process.env.NODE_ENV === 'test') {
    return new TestPlatform()
  }
  if (CHATBOX_BUILD_TARGET === 'mobile_app') {
    return new MobilePlatform()
  } else if (typeof window !== 'undefined' && window.electronAPI) {
    return new DesktopPlatform(window.electronAPI)
  } else {
    return new WebPlatform()
  }
}

const platform = initPlatform()

/** Sync's remembered file hashes. */
export const blobHashStorage = createBlobHashStorage(platform.type === 'desktop' ? fileIdentity : undefined)

// Dropped here, so that a file overwritten while sync is not loaded is hashed again. The web has no sync.
if (platform.type !== 'web') {
  subscribeBlobChanges((key, change) => (change === 'write' ? blobHashStorage.remove(key) : undefined))
}

export default platform
