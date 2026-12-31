// Which file of a Template holds each field of the Link: azine.json, which
// is committed, keeps what a copy of the repository should inherit;
// azine.local.json, which git ignores, gets everything about this one
// deployment. Choices are inherited; IDs and Azure names never are.
//
// This table is the one place that says it: splitting, joining and both
// files' JSON Schemas follow it (link-files.ts, link-json-schema.ts), and a
// field of the Link's schema that isn't in it fails a test.

/** Which file a field is in: `committed` for azine.json, `local` for azine.local.json, `both` for what each needs (a format version, the name that matches an App's two entries); `split` for an object, or a list of them, whose fields each have their own. */
export type FieldSide = { side: "committed" | "local" | "both" } | { side: "split"; fields: FieldSides };

/** An object's fields, each with its side. */
export type FieldSides = { readonly [field: string]: FieldSide };

const committed = { side: "committed" } as const;
const local = { side: "local" } as const;
const both = { side: "both" } as const;
const split = (fields: FieldSides) => ({ side: "split" as const, fields });

/** Fields of a list of Apps that a Template has in neither file: the local file's `apps` holds those Apps beside the others. */
export const listedInApps: readonly string[] = ["otherApps"];

export const linkSides = {
  formatVersion: both,
  template: committed,
  azineVersion: committed,
  projectId: local,
  name: committed,
  namingScheme: local,
  tags: local,
  names: local,
  // An App that moved (`movedTo`) is whole in the local file: a copy has nothing to do with it.
  apps: split({
    name: both,
    path: committed,
    from: committed,
    kind: committed,
    schedule: committed,
    trigger: committed,
    command: committed,
    target: committed,
    framework: committed,
    buildCommand: committed,
    startCommand: committed,
    envFiles: committed,
    env: committed,
    addresses: committed,
    containerApp: local,
    identity: local,
    functionPlan: local,
    storageAccount: local,
    access: committed,
    appRegistration: local,
    madeAppRegistration: local,
    madePreviewRegistration: local,
    previewAppRegistration: local,
    movedTo: local,
    minReplicas: committed,
    maxReplicas: committed,
    timeout: committed,
    retries: committed,
    parallelism: committed,
    cpu: committed,
    memory: committed,
    maxInstances: committed,
    instanceMemory: committed,
  }),
  // In neither file of a Template (`listedInApps`).
  otherApps: local,
  appRegistration: local,
  madeAppRegistration: local,
  stages: split({
    production: split({
      subscription: local,
      resourceGroup: local,
      environment: local,
      region: local,
      registry: local,
      network: committed,
      addressRange: local,
      logAnalytics: local,
      vnet: local,
      ciIdentity: local,
      registryPrivate: local,
      stagingRegistry: local,
      subnet: local,
      endpointSubnet: local,
      functionsSubnet: local,
      dnsZones: local,
      existing: local,
    }),
    preview: local,
  }),
  ci: split({
    provider: local,
    repository: local,
    previews: committed,
    runner: local,
    registryWidePush: local,
    savedCopy: local,
    signIn: committed,
    previewAccess: committed,
    previewRegistration: committed,
    madePreviewRegistration: local,
    previewAppRegistration: local,
  }),
  telemetry: local,
} satisfies FieldSides;
