/** Top-level keys of the renderer key-value store. */
export enum StorageKey {
  ChatSessions = 'chat-sessions',
  Configs = 'configs',
  Settings = 'settings',
  MyCopilots = 'myCopilots',
  ConfigVersion = 'configVersion',
  RemoteConfig = 'remoteConfig',
  ChatSessionsList = 'chat-sessions-list',
  ChatSessionSettings = 'chat-session-settings',
  PictureSessionSettings = 'picture-session-settings',
  SessionFolders = 'session-folders',
  AuthInfo = 'authInfo',
  // Character sync of this device. Never exported in backups or written by an import.
  CopilotSync = 'copilot-sync',
  CopilotSyncRecovery = 'copilot-sync-recovery',
  CopilotSyncRecoveryDamaged = 'copilot-sync-recovery-damaged',
  // Folder sync of this device. Never exported in backups or written by an import.
  FolderSync = 'folder-sync',
}
