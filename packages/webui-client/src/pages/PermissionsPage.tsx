import type { JSX } from 'react'
import { STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import type { ControlPlaneRpcClient } from '../lib/rpc-client.ts'
import { PoliciesMatrixSection } from './permissions/PoliciesMatrixSection.tsx'
import { SparseLevelsSection } from './permissions/SparseLevelsSection.tsx'

/** Props accepted by {@link PermissionsPage}. */
export interface PermissionsPageProps {
  /** Strongly typed RPC client targeting `permissions/*` control plane methods. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts write mutations when the authenticated principal has `observer` role. */
  readonly isReadOnly?: boolean
}

/**
 * Permission Matrix management page exposing editable permission levels
 * and dynamic explicit allow/deny capability policies.
 *
 * @param props - Typed RPC client and RBAC read-only observer flag.
 * @returns Borderless Studio permissions workspace.
 */
export function PermissionsPage(props: PermissionsPageProps): JSX.Element {
  const isReadOnly = props.isReadOnly ?? false
  return (
    <div className="space-y-6">
      {isReadOnly && (
        <div
          className={`px-4 py-2.5 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.info}`}
        >
          当前为只读模式，仅允许查看权限等级与策略列表。
        </div>
      )}
      <SparseLevelsSection rpcClient={props.rpcClient} isReadOnly={isReadOnly} />
      <PoliciesMatrixSection rpcClient={props.rpcClient} isReadOnly={isReadOnly} />
    </div>
  )
}
