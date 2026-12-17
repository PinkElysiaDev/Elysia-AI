/**
 * Browser-safe public entrypoint for `@elysia-ai/webui-client` UI extension primitives:
 * hardened `McpAppSandbox` iframe bridge and `SlotCore` third-party extension SDK.
 *
 * Strictly zero Node built-ins, zero server runtime imports, and zero forced full-page reloads.
 */

export {
  clampMcpAppHeight,
  DEFAULT_MCP_APP_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_MCP_APP_HEIGHT_PX,
  DEFAULT_MCP_APP_RPC_TIMEOUT_MS,
  isAllowedMcpRpcTarget,
  isForbiddenHostCredentialTarget,
  isSafeMcpAppEntryUrl,
  MAX_MCP_APP_HEIGHT_PX,
  MCP_APP_IFRAME_SANDBOX,
  MCP_APP_INIT_EVENT_TYPE,
  MCP_APP_PROTOCOL_VERSION,
  MCP_APP_READY_EVENT_TYPE,
  type McpAppRpcInvoker,
  McpAppSandbox,
  type McpAppSandboxProps,
  type McpAppSandboxStatus,
  type McpAppSecurityViolation,
  type McpAppSecurityViolationReason,
  type McpAppToastPayload,
  type McpAppToastTone,
  MIN_MCP_APP_HEIGHT_PX,
} from './components/McpAppSandbox.tsx'

export {
  PluginCustomNavPageHost,
  type PluginCustomNavPageHostProps,
  PluginUiHost,
  type PluginUiHostProps,
} from './components/PluginUiHost.tsx'
export {
  DynamicComboboxField,
  type DynamicComboboxFieldProps,
  SchemaForm,
  type SchemaFormNotifyFn,
  type SchemaFormProps,
  SecretVaultField,
  type SecretVaultFieldProps,
} from './components/schema-form/index.ts'
export {
  buildPluginUiAssetUrl,
  ELYSIA_STUDIO_SDK_VERSION,
  type ElysiaStudioBrowserSdk,
  installElysiaStudioSdk,
  isSafePluginUiAssetUrl,
  type LoadedPluginUiModule,
  loadPluginUiModule,
  type PluginCustomConfigProps,
  type PluginCustomDomMountFn,
  type PluginCustomNavPageProps,
  type PluginUiModuleImporter,
} from './lib/plugin-ui-loader.ts'
export {
  applyPresetValues,
  evaluateUiCondition,
  getNestedPathValue,
  readUiFieldValue,
  setNestedPathValue,
} from './lib/ui-condition.ts'

export {
  assertCompatibleSlotSdkVersion,
  buildDeterministicSlotId,
  createSlotRegistry,
  defaultSlotRegistry,
  defineElysiaSlotExtension,
  type ElysiaSlotExtension,
  type ElysiaSlotExtensionDefinition,
  type ElysiaSlotExtensionSlotSpec,
  isSupportedSlotSdkVersion,
  type ReadonlySlotExtensionContext,
  type RegisterExtensionSlotsOptions,
  type RegisteredExtensionHandle,
  registerExtensionSlots,
  SLOT_SDK_API_VERSION,
  type SlotAbdicationRecord,
  type SlotContext,
  type SlotCoreRegistry,
  type SlotEntry,
  SlotErrorBoundary,
  type SlotErrorBoundaryProps,
  type SlotExtensionFaultEvent,
  SlotExtensionSdkError,
  SlotExtensionSdkErrorCode,
  type SlotExtensionTheme,
  SlotHost,
  type SlotHostProps,
  SlotKind,
  type SlotRegistrationInput,
  type SlotRegistryListener,
  type SlotRenderProps,
  SlotScope,
  SUPPORTED_SLOT_SDK_VERSIONS,
  useReadonlySlotContext,
  useSlotAbdicate,
  useSlotExtensionContext,
  useSlotTheme,
} from './slots/index.ts'
