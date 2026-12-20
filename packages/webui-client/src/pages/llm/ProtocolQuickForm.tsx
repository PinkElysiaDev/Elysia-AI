/**
 * Quick-mapping form (`SimpleCustomProtocolSpec`) inside {@link LlmProtocolEditorModal}.
 */

import type { JSX } from 'react'
import type { SimpleCustomProtocolSpec } from './llm-rpc.ts'

/** Editable string-backed state for the quick custom protocol mapping form. */
export interface QuickProtocolFormDraft {
  readonly id: string
  readonly name: string
  readonly basePath: string
  readonly streamPath: string
  readonly modelsPath: string
  readonly method: 'POST' | 'PUT' | 'PATCH'
  readonly authLocation: 'header' | 'query' | 'none'
  readonly authName: string
  readonly authPrefix: string
  readonly modelField: string
  readonly systemField: string
  readonly messagesField: string
  readonly messageRoleField: string
  readonly messageContentField: string
  readonly textPointer: string
  readonly reasoningPointer: string
  readonly finishReasonPointer: string
  readonly streamTextDeltaPointer: string
  readonly modelsItemsPointer: string
  readonly modelsIdPointer: string
}

const DEFAULT_MODEL_FIELD = 'model'
const DEFAULT_MESSAGES_FIELD = 'messages'
const DEFAULT_ROLE_FIELD = 'role'
const DEFAULT_CONTENT_FIELD = 'content'

/** Create a default quick-mapping form draft for a new custom protocol. */
export function createDefaultQuickProtocolDraft(): QuickProtocolFormDraft {
  return {
    id: '',
    name: '',
    basePath: '/v1/chat/completions',
    streamPath: '',
    modelsPath: '/v1/models',
    method: 'POST',
    authLocation: 'header',
    authName: 'Authorization',
    authPrefix: 'Bearer ',
    modelField: DEFAULT_MODEL_FIELD,
    systemField: '',
    messagesField: DEFAULT_MESSAGES_FIELD,
    messageRoleField: DEFAULT_ROLE_FIELD,
    messageContentField: DEFAULT_CONTENT_FIELD,
    textPointer: '/choices/0/message/content',
    reasoningPointer: '',
    finishReasonPointer: '/choices/0/finish_reason',
    streamTextDeltaPointer: '/choices/0/delta/content',
    modelsItemsPointer: '/data',
    modelsIdPointer: '/id',
  }
}

/** Populate {@link QuickProtocolFormDraft} from an existing saved {@link SimpleCustomProtocolSpec}. */
export function fromSimpleCustomProtocolSpec(
  spec: SimpleCustomProtocolSpec,
): QuickProtocolFormDraft {
  return {
    id: spec.id,
    name: spec.name,
    basePath: spec.basePath,
    streamPath: spec.streamPath ?? '',
    modelsPath: spec.modelsPath ?? '',
    method: spec.method ?? 'POST',
    authLocation: spec.auth.location,
    authName: spec.auth.name ?? '',
    authPrefix: spec.auth.prefix ?? '',
    modelField: spec.requestMap.modelField,
    systemField: spec.requestMap.systemField ?? '',
    messagesField: spec.requestMap.messagesField,
    messageRoleField: spec.requestMap.messageRoleField ?? DEFAULT_ROLE_FIELD,
    messageContentField: spec.requestMap.messageContentField ?? DEFAULT_CONTENT_FIELD,
    textPointer: spec.responseMap.textPointer,
    reasoningPointer: spec.responseMap.reasoningPointer ?? '',
    finishReasonPointer: spec.responseMap.finishReasonPointer ?? '',
    streamTextDeltaPointer: spec.streamMap?.textDeltaPointer ?? '',
    modelsItemsPointer: spec.modelsMap?.itemsPointer ?? '',
    modelsIdPointer: spec.modelsMap?.idPointer ?? '',
  }
}

function optionalTrimmed(value: string): string | undefined {
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Convert {@link QuickProtocolFormDraft} to a {@link SimpleCustomProtocolSpec} payload. */
export function toSimpleCustomProtocolSpec(
  draft: QuickProtocolFormDraft,
): SimpleCustomProtocolSpec {
  const streamPath = optionalTrimmed(draft.streamPath)
  const modelsPath = optionalTrimmed(draft.modelsPath)
  const systemField = optionalTrimmed(draft.systemField)
  const messageRoleField = optionalTrimmed(draft.messageRoleField)
  const messageContentField = optionalTrimmed(draft.messageContentField)
  const reasoningPointer = optionalTrimmed(draft.reasoningPointer)
  const finishReasonPointer = optionalTrimmed(draft.finishReasonPointer)
  const streamDeltaPointer = optionalTrimmed(draft.streamTextDeltaPointer)
  const modelsItemsPointer = optionalTrimmed(draft.modelsItemsPointer)
  const modelsIdPointer = optionalTrimmed(draft.modelsIdPointer)

  return {
    id: draft.id.trim(),
    name: draft.name.trim(),
    basePath: draft.basePath.trim(),
    ...(streamPath !== undefined ? { streamPath } : {}),
    ...(modelsPath !== undefined ? { modelsPath } : {}),
    method: draft.method,
    auth:
      draft.authLocation === 'none'
        ? { location: 'none' }
        : {
            location: draft.authLocation,
            name: draft.authName.trim(),
            ...(draft.authPrefix.length > 0 ? { prefix: draft.authPrefix } : {}),
          },
    requestMap: {
      modelField: draft.modelField.trim(),
      messagesField: draft.messagesField.trim(),
      ...(systemField !== undefined ? { systemField } : {}),
      ...(messageRoleField !== undefined ? { messageRoleField } : {}),
      ...(messageContentField !== undefined ? { messageContentField } : {}),
    },
    responseMap: {
      textPointer: draft.textPointer.trim(),
      ...(reasoningPointer !== undefined ? { reasoningPointer } : {}),
      ...(finishReasonPointer !== undefined ? { finishReasonPointer } : {}),
    },
    ...(streamDeltaPointer !== undefined
      ? { streamMap: { textDeltaPointer: streamDeltaPointer } }
      : {}),
    ...(modelsItemsPointer !== undefined && modelsIdPointer !== undefined
      ? { modelsMap: { itemsPointer: modelsItemsPointer, idPointer: modelsIdPointer } }
      : {}),
  }
}

function QuickSelectField<TValue extends string>(props: {
  readonly id: string
  readonly label: string
  readonly value: TValue
  readonly options: readonly { readonly value: TValue; readonly label: string }[]
  readonly isMono?: boolean
  readonly isReadOnly: boolean
  readonly onChange: (value: TValue) => void
}): JSX.Element {
  return (
    <div className="space-y-1">
      <label
        htmlFor={props.id}
        className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
      >
        {props.label}
      </label>
      <select
        id={props.id}
        disabled={props.isReadOnly}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value as TValue)}
        className={`studio-input${props.isMono ? ' studio-mono' : ''} cursor-pointer`}
      >
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}

const HTTP_METHOD_OPTIONS: readonly {
  readonly value: QuickProtocolFormDraft['method']
  readonly label: string
}[] = [
  { value: 'POST', label: 'POST' },
  { value: 'PUT', label: 'PUT' },
  { value: 'PATCH', label: 'PATCH' },
]

const AUTH_LOCATION_OPTIONS: readonly {
  readonly value: QuickProtocolFormDraft['authLocation']
  readonly label: string
}[] = [
  { value: 'header', label: '请求头' },
  { value: 'query', label: '查询参数' },
  { value: 'none', label: '无需鉴权' },
]

function QuickField(props: {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly placeholder: string
  readonly isMono?: boolean
  readonly isReadOnly: boolean
  readonly onChange: (value: string) => void
}): JSX.Element {
  return (
    <div className="space-y-1">
      <label
        htmlFor={props.id}
        className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
      >
        {props.label}
      </label>
      <input
        id={props.id}
        type="text"
        disabled={props.isReadOnly}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        placeholder={props.placeholder}
        className={`studio-input${props.isMono ? ' studio-mono' : ''}`}
      />
    </div>
  )
}

interface QuickTextFieldSpec {
  readonly id: string
  readonly field: keyof Omit<QuickProtocolFormDraft, 'method' | 'authLocation'>
  readonly label: string
  readonly placeholder: string
  readonly isMono?: boolean
}

const REQUEST_MAP_FIELDS: readonly QuickTextFieldSpec[] = [
  {
    id: 'protocol-quick-model-field',
    field: 'modelField',
    label: '模型字段名',
    placeholder: 'model',
    isMono: true,
  },
  {
    id: 'protocol-quick-messages-field',
    field: 'messagesField',
    label: '消息字段名',
    placeholder: 'messages',
    isMono: true,
  },
  {
    id: 'protocol-quick-system-field',
    field: 'systemField',
    label: '系统提示字段（可选）',
    placeholder: 'system',
    isMono: true,
  },
  {
    id: 'protocol-quick-role-field',
    field: 'messageRoleField',
    label: '消息角色字段',
    placeholder: 'role',
    isMono: true,
  },
  {
    id: 'protocol-quick-content-field',
    field: 'messageContentField',
    label: '消息内容字段',
    placeholder: 'content',
    isMono: true,
  },
]

const RESPONSE_MAP_FIELDS: readonly QuickTextFieldSpec[] = [
  {
    id: 'protocol-quick-text-pointer',
    field: 'textPointer',
    label: '回复文本路径',
    placeholder: '/choices/0/message/content',
    isMono: true,
  },
  {
    id: 'protocol-quick-stream-delta',
    field: 'streamTextDeltaPointer',
    label: '流式增量文本路径（可选）',
    placeholder: '/choices/0/delta/content',
    isMono: true,
  },
  {
    id: 'protocol-quick-reasoning-pointer',
    field: 'reasoningPointer',
    label: '思考内容路径（可选）',
    placeholder: '/choices/0/message/reasoning_content',
    isMono: true,
  },
  {
    id: 'protocol-quick-finish-pointer',
    field: 'finishReasonPointer',
    label: '结束原因路径（可选）',
    placeholder: '/choices/0/finish_reason',
    isMono: true,
  },
  {
    id: 'protocol-quick-models-items',
    field: 'modelsItemsPointer',
    label: '模型列表数组路径（可选）',
    placeholder: '/data',
    isMono: true,
  },
  {
    id: 'protocol-quick-models-id',
    field: 'modelsIdPointer',
    label: '模型标识路径（可选）',
    placeholder: '/id',
    isMono: true,
  },
]

function QuickFieldGroup(props: {
  readonly title: string
  readonly fields: readonly QuickTextFieldSpec[]
  readonly columnsClass: string
  readonly draft: QuickProtocolFormDraft
  readonly isReadOnly: boolean
  readonly onUpdate: (patch: Partial<QuickProtocolFormDraft>) => void
}): JSX.Element {
  return (
    <div className="pt-3 studio-hairline-t space-y-3">
      <h4 className="studio-overline">{props.title}</h4>
      <div className={`grid grid-cols-1 ${props.columnsClass} gap-3`}>
        {props.fields.map((spec) => (
          <QuickField
            key={spec.id}
            id={spec.id}
            label={spec.label}
            value={props.draft[spec.field]}
            placeholder={spec.placeholder}
            isMono={spec.isMono}
            isReadOnly={props.isReadOnly}
            onChange={(value) => props.onUpdate({ [spec.field]: value })}
          />
        ))}
      </div>
    </div>
  )
}

/** Props accepted by {@link ProtocolQuickForm}. */
export interface ProtocolQuickFormProps {
  readonly draft: QuickProtocolFormDraft
  readonly isReadOnly: boolean
  readonly onChange: (next: QuickProtocolFormDraft) => void
}

/**
 * Plain-language form editing standard request/response field paths without raw JSON.
 */
export function ProtocolQuickForm(props: ProtocolQuickFormProps): JSX.Element {
  const { draft } = props
  const update = (patch: Partial<QuickProtocolFormDraft>): void =>
    props.onChange({ ...draft, ...patch })

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <QuickField
          id="protocol-quick-id"
          label="协议标识"
          value={draft.id}
          placeholder="my-gateway"
          isMono
          isReadOnly={props.isReadOnly}
          onChange={(id) => update({ id })}
        />
        <QuickField
          id="protocol-quick-name"
          label="名称"
          value={draft.name}
          placeholder="我的兼容接口"
          isReadOnly={props.isReadOnly}
          onChange={(name) => update({ name })}
        />
        <QuickField
          id="protocol-quick-base-path"
          label="请求路径"
          value={draft.basePath}
          placeholder="/v1/chat/completions"
          isMono
          isReadOnly={props.isReadOnly}
          onChange={(basePath) => update({ basePath })}
        />
        <QuickSelectField
          id="protocol-quick-method"
          label="请求方法"
          value={draft.method}
          options={HTTP_METHOD_OPTIONS}
          isMono
          isReadOnly={props.isReadOnly}
          onChange={(method) => update({ method })}
        />
        <QuickField
          id="protocol-quick-stream-path"
          label="流式路径（可选）"
          value={draft.streamPath}
          placeholder="/v1/chat/completions"
          isMono
          isReadOnly={props.isReadOnly}
          onChange={(streamPath) => update({ streamPath })}
        />
        <QuickField
          id="protocol-quick-models-path"
          label="模型列表路径（可选）"
          value={draft.modelsPath}
          placeholder="/v1/models"
          isMono
          isReadOnly={props.isReadOnly}
          onChange={(modelsPath) => update({ modelsPath })}
        />
      </div>

      <div className="pt-3 studio-hairline-t space-y-3">
        <h4 className="studio-overline">鉴权方式</h4>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <QuickSelectField
            id="protocol-quick-auth-location"
            label="鉴权位置"
            value={draft.authLocation}
            options={AUTH_LOCATION_OPTIONS}
            isReadOnly={props.isReadOnly}
            onChange={(authLocation) => update({ authLocation })}
          />
          {draft.authLocation !== 'none' && (
            <>
              <QuickField
                id="protocol-quick-auth-name"
                label="参数名称"
                value={draft.authName}
                placeholder="Authorization"
                isMono
                isReadOnly={props.isReadOnly}
                onChange={(authName) => update({ authName })}
              />
              <QuickField
                id="protocol-quick-auth-prefix"
                label="值前缀（可选）"
                value={draft.authPrefix}
                placeholder="Bearer "
                isMono
                isReadOnly={props.isReadOnly}
                onChange={(authPrefix) => update({ authPrefix })}
              />
            </>
          )}
        </div>
      </div>

      <QuickFieldGroup
        title="请求体字段"
        fields={REQUEST_MAP_FIELDS}
        columnsClass="sm:grid-cols-3"
        draft={draft}
        isReadOnly={props.isReadOnly}
        onUpdate={update}
      />

      <QuickFieldGroup
        title="响应与模型列表路径"
        fields={RESPONSE_MAP_FIELDS}
        columnsClass="sm:grid-cols-2"
        draft={draft}
        isReadOnly={props.isReadOnly}
        onUpdate={update}
      />
    </div>
  )
}
