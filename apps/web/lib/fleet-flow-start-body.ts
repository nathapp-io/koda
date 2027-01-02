import type { FlowStartFormValues } from '~/lib/fleet-flow-start-form'

/** The API request body used to start a flow from a thread. */
export interface FlowStartBody {
  features: { feature: string; specPath: string; dependsOn: string[]; tickets?: string[] }[]
  roles: { reviewer: string; supervisor: string }
  costCapUsd: number
  /** mock-flow-checks: the notice of a missing mock was shown; the API takes `true` or no key. */
  ackNoMock?: true
}

/** Convert schema-parsed form values into a detached request body. */
export function toFlowStartBody(values: FlowStartFormValues, ackNoMock = false): FlowStartBody {
  return {
    features: values.features.map(({ feature, specPath, dependsOn, tickets }) => ({
      feature,
      specPath,
      dependsOn: [...dependsOn],
      ...(tickets === undefined ? {} : { tickets: [...tickets] }),
    })),
    roles: { reviewer: values.roles.reviewer, supervisor: values.roles.supervisor },
    costCapUsd: Number(values.costCapUsd),
    ...(ackNoMock ? { ackNoMock: true } : {}),
  }
}
