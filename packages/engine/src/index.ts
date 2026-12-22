export { ArmClient, armErrorCodes, armRetryReasons, armWriteOnlyCodes } from "./arm/client.ts";

export { containerApp, expressReason, groupIdOf, groupNameOf, isExpressEnvironment, jobApiVersion, managedEnvironment, nameOf, networkApiVersion, permissions, registry, resourceGroup, roleAssignment, roleDefinition, sameId, subscription, subscriptionOf, virtualNetwork } from "./arm/resources.ts";

export { azureCloud, flociCloud } from "./cloud.ts";

export { jobRunLogs, logsHintSchema, portalLink } from "./logs-hint.ts";

export { AzineError, errorCodes, isErrorCode, issuesText, rebuilt, whenRefused } from "./errors.ts";

export { grantRefused } from "./role-refusal.ts";

export type { RoleGrant } from "./role-refusal.ts";

export type { ArmClientOptions, ArmDeps, ArmErrorCode, ArmRetryReason, ArmWriteOnlyCode } from "./arm/client.ts";

export type {
  ManagedEnvironment,
  Permissions,
  Registry,
  ResourceGroup,
  RoleAssignment,
  RoleDefinition,
  Subscription,
} from "./arm/resources.ts";

export type { CloudProfile, Endpoint } from "./cloud.ts";

export type { LogsHint, Portal } from "./logs-hint.ts";

export type {
  AccessToken,
  Clock,
  DeployProgress,
  EngineDeps,
  Fetch,
  LogFields,
  Logger,
  LogLevel,
  ProgressStore,
  TokenCredential,
} from "./deps.ts";

export { pause } from "./deps.ts";

export type { ErrorCode, ErrorDetails, ErrorExtra } from "./errors.ts";

export type { Again, CiRun, DeployNextStep, EnvKeysWhere, EnvNextStep, NextStep, Operation, RangeChoice, SubnetChoice } from "./next-step.ts";

export { parseJson } from "./http/send.ts";

export type { Json } from "./http/send.ts";

export { certificateHint, explainNetworkError, proxyFor } from "./http/network-error.ts";

export { appAmong, changesAzure, ciTagged, ciTags, diffPlan, envSummarySchema, fingerprintTagged, withSettingsFingerprint, handedOver, isAssignmentKind, isLoginGrant, madeByAzine, madeForProject, needsConfirmation, ownerOf, previewTagged, ownershipOf, packedOf, refuseNewerTags, planNoticeSchema, planSchema, scheduledByAzine, withFingerprint, withRegistrations, withScheduleMark } from "./plan.ts";

export { absentHash, appliedValues, azureResource, azureValues, fingerprintFields, fingerprintOf, movedFingerprint, normalised } from "./fingerprint.ts";

export type { AzureResource, FieldValue, FingerprintField, FingerprintKind, FingerprintValues } from "./fingerprint.ts";

export { driftActions, driftCase, driftConflictReason, driftConflictSchema, driftDecision, driftFields, driftNotedReason, driftSameReason, driftSchema, driftTakenReason, isNotedReason, notedSchema, settleDrift, sizeValue, unknownMatch } from "./drift.ts";

export { conflictsOf, settleConflicts } from "./drift-conflicts.ts";

export type { ConflictSide, PlanConflict } from "./drift-conflicts.ts";

export type { Drift, DriftCase, DriftColumn, DriftConflict, DriftDecision, DriftField, DriftHashes, DriftSettled, DriftValue, Noted } from "./drift.ts";

export { forcedFields, forcedResetReason } from "./forced.ts";

export type { ForcedField } from "./forced.ts";

export { destroyChangesAzure, destroyPlanSchema, isCiRow } from "./destroy.ts";

export { diffDestroy, wholeGroupDelete, wholePreviewGroup } from "./destroy-diff.ts";

export { ciAssignmentBody, ciAssignmentCondition, ciAssignmentId, ciAudience, ciConditionVersion, ciGrantableRoles, ciIdentityBody, ciIdentityName, ciGrantBody, ciIssuer, ciNotActions, ciPermissions, ciRoleBody, ciRoleGuid, ciRoleHash, ciRoleName, ciRoleTag, ciSetup, registryWidePush, ciSubjects, ciTrustRuleNames, ciRoleActions, ciRoleDataActions, grantableUnder, missingCiActions, missingCiGrants, terminalOnlyActions, trustRuleBody } from "./ci-setup.ts";

export type { CiIdentitySetup, CiPermissions, CiPreviewsSetup, CiPlace, CiRegistries, CiRepo, CiRetiredSetup, CiRoleSetup, CiScopedAssignment, CiSetup, CiStage, FoundPermissions } from "./ci-setup.ts";

export { ciPlanChangesAzure, ciPlanKinds, ciPlanSchema, diffCiPlan } from "./ci-plan.ts";

export type { CiFound, CiPlan, CiPlanItem, CiPlanKind, FoundAssignment, FoundCiIdentity, FoundCiRole, FoundPreviews, FoundRetired, FoundTrustRule } from "./ci-plan.ts";

export { directoryRoles, environmentWildcard, grantDestroyRows, graphAppId, ownedByRoleId, premiumPlans, readSignIn, redirectRoleName } from "./ci-sign-in.ts";

export type { SignInGrantFound, SignInGrantPath, SignInPlan, SignInRead, SignInRegistration } from "./ci-sign-in.ts";

export { applyCiPlan, checkCiRights, ciGroupRights, ciRegistryIds, ciRightsNeeded, ciRoleWait, ciRoleWaitEvent, groupExists, readCiSetup, roleDefinitionApiVersion, subscriptionTenant } from "./ci-apply.ts";

export type { CiIdentityIds, CiRead, CiRightsPlace, CiRoleWaitEvent } from "./ci-apply.ts";

export { applyCi, checkCiDeployed, checkCiPlanRights, planCi, readCi, registryPushUnscoped, registryWidePushIn } from "./ci-flow.ts";

export type { CiApplied, CiChoices, CiInput, CiPlanned, CiPorts, CiProduction, CiReadOptions, CiReading, CiSignInReading } from "./ci-flow.ts";

export { ciWorkflow, ciWorkflowPath, defaultRunner, pinnedAzineVersion, runnerLabelProblem, withPinnedVersion, workflowActions } from "./ci-workflow.ts";

export { formatNewerDetails, formatStores, newerSentence, versionMark } from "./format-newer.ts";

export type { FormatStore, NewerFormat } from "./format-newer.ts";

export { signInAgainHint } from "./registry-access.ts";

export { ciPinShort, ciVersionOlder, compareVersions, newestOf, releaseFormats, storeWords } from "./formats.ts";

export type { CiPinShort, FirstFormat, Formats, LaterFormat, StoreValue } from "./formats.ts";

export type { CiWorkflowInput } from "./ci-workflow.ts";

export { planDestroy } from "./destroy-reads.ts";

export { ciPreviewsPrincipal } from "./ci-destroy.ts";

export { diffPreviewRemove, goneImagePreviews, planPreviewRemove, previewDestroyInputs, previewRegistry, pushedRecently, recentPushMinutes } from "./preview-remove.ts";

export type { GoneImages, PreviewFound, PreviewPlace, PreviewRegistry, PreviewRemoval, PreviewsFound } from "./preview-remove.ts";

export { planPreviewLogins, previewHosts, previewLeftovers, takeOffLeftovers, withPreviewLogins } from "./preview-logins.ts";

export type { LeftoversTaken, PreviewHost, PreviewLoginApp, PreviewLoginRows } from "./preview-logins.ts";

export type { Leftovers } from "./easy-auth.ts";

export { applyDestroy, decideLogsStep, decideSharedStep, groupDeleting } from "./destroy-apply.ts";

export { builtInRole, roleGuid, shortRoleName } from "./roles.ts";

export { purgeJobName, purgeScript } from "./purge.ts";

export type { PurgeOutcome } from "./purge.ts";

export { resourceUsers } from "./shared-use.ts";

export type { ResourceUsers } from "./shared-use.ts";

export type { DestroyAction, DestroyDiff, DestroyInput, DestroyItem, DestroyKind, DestroyPlan, DestroyScope, DestroyedProject, GoneResource } from "./destroy.ts";

export type { ImagesLeft } from "./destroy-reads.ts";

export type { DeletingGroup, DestroyApplied, DestroyRun, EnvironmentOutcome, ImagesWipe, KeptResource, LogsStep, SharedFacts, SharedStep, WipedImages } from "./destroy-apply.ts";

export type { AppIdentity, EnvSummary, NextOwner, Ownership, Plan, PlanAction, PlanInput, PlanItem, PlanNotice, PlanSymbol, ProjectIdentity, RegionChoice, RegionSource, ResourceKind, Tags } from "./plan.ts";

export { apply, appSteps } from "./apply.ts";

export { appPlan, environmentForJobs, mergePlans, planProject, unchangedApps } from "./project-plan.ts";

export { appMadeTagged, madeIdentityWrite, recreatedApps, recreatedReason, withMadeMark, withRecreated } from "./plan.ts";

export type { AppToPlan } from "./project-plan.ts";

export { productionDeployed, readAppHealth, readAppStatus, readProjectApps } from "./project-status.ts";

export type { AppRow, AppToRead, JobFields, JobRow, ProjectApps, SharedRows, StageToRead } from "./project-status.ts";

export { previewResources, readPreviews } from "./previews.ts";

export type { PreviewApp, PreviewResource, PreviewRow } from "./previews.ts";

export { anyHeld, applyScopedEdit, askedScopesFor, heldByScope, heldPushWrites, heldEnv, heldListing, heldWrites, holderMissing, isOnProduction, keyScopesFor, productionKeys, productionOnlyKeyNames, reachesPreviews, refuseMissingScope, refuseMissingScopes, sameScopes, scopeNames, scopesAfter, scopesOf, scopeWords, withoutPlace, withPlace } from "./env-scoped.ts";

export type { EnvPlace, HeldByScope, HeldListed, KeyScopes, RunningPreview, ScopedApplied, ScopedAt, ScopesChange } from "./env-scoped.ts";

export { buildToolImage, buildToolRepository, buildTools, buildToolsItem } from "./build-tools.ts";

export type { BuildTool } from "./build-tools.ts";

export type { Applied, AppliedInfrastructure, AppSteps, ApplyRun, ImageStep, ImageTarget, RanImage, Unstage } from "./apply.ts";

export { importImage, isPrivateRegistry, stagedFor, stagingRegistryId } from "./import.ts";

export type { ImportedImage, ImportOutcome } from "./import.ts";

export { appKinds, appResourceId, defaultPort, defaultTarget, isAppKind, isAppResource, sharesKind, targetNamed, targetNames, targetOf, targetOfKind } from "./target.ts";

export { detect, findApps, savedDetection, workspaceManagerOf } from "./detect.ts";

export { frameworkOf, frameworkOn, frameworkSlug, frameworkSlugs, route, serverEntryOf } from "./framework.ts";

export { azureRegions } from "./regions.ts";

export { honoFunctionFiles, honoNodeServerVersion, honoServerConfig, honoServerFile } from "./hono-entry.ts";

export { expressFunctionFiles } from "./express-entry.ts";

export { startsTheApp } from "./entry-files.ts";

export { functionsEntryFiles } from "./functions-entry.ts";

export type { FunctionsEntry } from "./functions-entry.ts";

export type { AddedFile } from "./entry-files.ts";

export type { HonoEntry } from "./hono-entry.ts";

export type { ExpressDetection, ExpressEntry } from "./express-entry.ts";

export { buildOrderOf, functionAppFolder, functionAppFolderCommand, isPackageOf, packageNameOf, packageSelector, rootBuildOf, usesTurbo, workspaceAt, workspaceCommands, writesCommandsFor, yarnInstall, yarnLineOf } from "./workspace.ts";

export type { PackageRef, WorkspaceCommands, YarnLine } from "./workspace.ts";

export type { AppWorkspace, Detection, FolderFiles, FoundApp, FoundApps, FoundLibrary, NamedFramework, OuterWorkspace } from "./detect.ts";

export type { BuildArgs, Framework, Route, RunArgs } from "./framework.ts";

export { envFileNames, envKeyNames, exampleEnvFileNames, localEnvFile, parseEnvFiles, portKey } from "./env-files.ts";

export { checkPullKeys, envPull, envPullDiff } from "./env-pull.ts";

export type { EnvPullDiff, EnvPulled, EnvSkipped, PullSource } from "./env-pull.ts";

export type { EnvFiles, EnvFileText, EnvKey, EnvValue } from "./env-files.ts";

export { envNameProblem, envRecordSecret, envRecordSetting, envWrite, envWriter, firstDeployEnv, portIsAzines, readRecord, recordOf, recordOver, refusePushedPort } from "./env-record.ts";

export { appSettingsEnv } from "./functions-env.ts";

export type { EnvNameContext, EnvNameProblem, EnvRecord, EnvStore, EnvVar, EnvWrite, EnvWriter, RecordedKey, Written } from "./env-record.ts";

export { secretNameOf } from "./secret-store.ts";

export { applyHolder, branchValues, envHolderId, envHolderName, envScopes, heldScopes, holderEnvironmentId, holderState, previewValues, pulledValues, readHolder, removeBranchValues, writeHolder } from "./env-holder.ts";

export type { EnvScope, HeldPlace, HeldValue, HeldWrite, HolderWrites, PreviewEnv } from "./env-holder.ts";

export { azureEnvOf } from "./container-apps-env.ts";

export { applyFunctionApp, defaultNodeVersion, functionAppNames, functionSteps } from "./functions.ts";

export type { AppliedFunctionApp, FunctionPackage, FunctionSteps, FunctionsApplyRun } from "./functions.ts";

export { askedPushRows, envDiff, envEditChange, envListing, envMissing, envNamesListing, envPush, envPushChoices, parseEnvLines, shellNameNotices, tickedPushChoices } from "./env-change.ts";

export type { AzureEnv, AzureKey, EnvChange, EnvChangeSummary, EnvConflict, EnvDiff, EnvEdit, EnvListed, EnvMissingKey, EnvPush, EnvPushChoices, EnvPushGiven, ShellNameNotice } from "./env-change.ts";

export { readDeployedEnv, readDeployedListing, readDeployedValues, readDeployedView, writeEnvChange } from "./env-apply.ts";

export type { EnvApplied, EnvListing, DeployedApp, EnvView } from "./env-apply.ts";

export type { AppHealth, AppKind, AppStatus, EnvApp, EnvRead, PushedImage, Target, TargetName } from "./target.ts";

export { appObject, appSorts, isJob } from "./app-object.ts";

export { deployOrder, fromSourceProblem, imageParts, imageSources, pinnedDigest, pinnedReference, withCompanions } from "./image-sources.ts";

export type { FromCandidate, FromSourceProblem, ImageEntry, ImageSource } from "./image-sources.ts";

export { checkSchedule, jobArgs, jobPlanSchema, jobTriggers, scheduleHint, scheduleProblem, unclosedQuote } from "./job-spec.ts";

export type { JobPlan } from "./job-spec.ts";

export { localTime, nextRun, scheduleEnglish, scheduleLine, scheduleWords } from "./schedule.ts";

export type { ScheduleWords, ShownIn } from "./schedule.ts";

export { jobChanges, jobPropertiesWith, jobSettingNames, jobSettingsProblem } from "./job-settings.ts";

export type { JobChange, JobSettingName, JobSettings } from "./job-settings.ts";

export { caseless, entryInOrder, existingChoices, jobSettingsOf, linkApp, linkFileName, linkJsonSchema, linkTextOf, linkedPreviewGroup, projectOf, readLinkText, settingsOf, stagePlace, withFields, withSettings } from "./link.ts";

export type { AppEntry, Link, StagePlace } from "./link.ts";

export { checkJobCommand, jobChoiceNames, setJobChoices } from "./job-choices.ts";

export type { JobChoiceName, JobChoices, JobChoicesChange, JobChoicesSet, JobChoicesStore, JobOfChoices } from "./job-choices.ts";

export { jobRunStates, jobToRun, readJobRun, readJobRuns, readJobState, runFailure, shownRuns, startJobRun, waitJobRun } from "./job-runs.ts";

export type { JobRun, JobRunState, JobState, JobToRun, LastRun, RunFailure } from "./job-runs.ts";

export { appSettingNames, appSettingsChangeProblem, appSettingsProblem, setAppSettings, settingsChanged, fieldsListed, readAppSettings, settingLabel, settingsGiven, sizingOf, writtenSettings } from "./app-settings.ts";

export { settingsChangeReason, settingsChanges } from "./settings-changes.ts";

export { sizedTemplate, templateSizing } from "./container-apps-settings.ts";

export { scaleSizing, sizedScale } from "./functions-settings.ts";

export type { AppSettingName, AppSettings, AppSettingsApplied, AppSettingsRead, AppSettingsSet, AppSettingsStore, SettingChanged, SettingPair, SettingRead, SettingsProblem, SettingsSource, SettingValue } from "./app-settings.ts";

export type { AppObject, AppSort } from "./app-object.ts";

export { buildValuesOf, envHash, imageKey, readAppEnv, rebuildTag, runningEnvHash, runsOtherImage } from "./build-env.ts";

export { apiVersions } from "./api-versions.ts";

export { canCreateResourceGroups, cantMakeGroups, checkPreviewGroup, previewGroupState, namedPreviewGroup, planEnvHolder, planPreviewsEnv, defaultRegion, fallbackRegion, groupDeleteTime, infrastructureChoicesSchema, isDeletingGroup, planInfrastructure, readRegistryById, readSubscriptionOffer, refuseGroupDeleting, regionOptions } from "./infrastructure.ts";

export type { InfrastructureChoices, PlanOptions, PreviewsEnvPlan, PreviewsKeys, RegionOption, RegistryById } from "./infrastructure.ts";

export { remoteBuildActions, tasksRefusingOffer } from "./remote-build.ts";

export { pullWaitEvent, registryLookupFailed, registryLookupMs, registryLookupRetryMs } from "./pull-wait.ts";

export type { PullGrant, PullWaitEvent } from "./pull-wait.ts";

export { cancelRemoteRun, followRemoteRun, runEndedElsewhere, runTimedOut, scheduleRemoteRun, sourceUploadUrl, uploadSource } from "./remote-run.ts";

export type { RemoteRunContext, RunEnd, RunStatus, RunTask, RunWatcher, ScheduledRun, SourceUpload } from "./remote-run.ts";

export { plain } from "./plain.ts";

export { plural } from "./plural.ts";

export { appName, appNameProblem, appNameRule, checkEnvironmentSubscription, checkName, choiceNames, environmentIdOf, environmentIdParts, isGuid, maxAppName, nameRules, projectHash, projectRegistryName, registryIdParts, registryName, takenAppName } from "./names.ts";

export { approvalAction, checkRights, grantWaitEvent, rightsCheckedEvent, importAction, joinAction, missingRights, vnetJoinAction, zoneJoinAction } from "./rights.ts";

export type { DeployScopes, GrantWaitEvent, Join, RightNeeded } from "./rights.ts";

export type { ChoiceName, NameRules } from "./names.ts";

export { imageRepository, previewIdentityName, previewGroup, previewRepositories, previewResourceName, previewStage, previewStorageName, productionStage, stageGroup, stageSchema, stageSettings } from "./stage.ts";

export type { PreviewGroup, PreviewStage, Stage } from "./stage.ts";

export { allocateAddressRange, checkAddressRange, defaultAddressBand, freeSubnetRange, prefixLength } from "./address-allocation.ts";

export type { AddressAllocation, AddressAllocationInput, AddressArgument, AddressBand, AddressBandDetails, AddressOverlap, AddressSubnets, KnownNetwork, TakenRanges } from "./address-allocation.ts";

export { functionsSubnetName, projectVnetId, proposedAddressRange, vnetIdFor, vnetOfSubnet } from "./network.ts";

export { registryZoneName, zoneClash } from "./endpoints.ts";

export type { ZoneClash } from "./endpoints.ts";

export { GraphClient, isRequestDenied } from "./graph/client.ts";

export type { GraphDeps } from "./graph/client.ts";

export { GitHubClient, githubApiUrl } from "./github/client.ts";

export type { GitHubComment, GitHubDeps, GitHubOptions, GitHubPull, GitHubRepoName, GitHubRepository } from "./github/client.ts";

export { emptyPrComment, isPrComment, prCommentState, prCommentStateSchema, renderPrComment, withPrChange } from "./github/pr-comment.ts";

export type { PrCommentChange, PrCommentState, PrProduction, PrRow, PrSignIn } from "./github/pr-comment.ts";

export { mergedPullRequest, prCommentAuthor, prFailedRow, prRowsOf, upsertPrComment } from "./github/pr-comment-write.ts";

export type { PrCommentTarget } from "./github/pr-comment-write.ts";

export { accessValues, needsLogin, previewRegistrationModes, registrationDestroySchema, registrationItemSchema, signInGrantDestroySchema, signInModes, tenantSchema } from "./login-plan.ts";

export type { Access, KeptUri, PreviewRegistration, RegistrationDestroy, RegistrationItem, SignIn, SignInGrantDestroy, Tenant } from "./login-plan.ts";

export { applyLogin, mayCreateRegistrations, broughtOwnership, broughtRow, callbackUri, mergeRedirectNotices, diffPeopleRegistration, diffRegistration, diffRegistrationDestroy, findAppRegistration, findProjectRegistration, findRegistration, graphClient, makeRegistration, planLoginDestroy, planLogins, readTenant, registrationName, registrationTag, makePreviewRegistrations, deletePreviewsRegistration, previewsRegistrationKey } from "./easy-auth.ts";

export { asksPreviewAccess, asksPreviewRegistration, previewLoginOf, previewRegistrationsWanted, previewsRegistrationName } from "./preview-access.ts";

export type { PreviewAccessApp, PreviewRegistrationWanted, PreviewSide } from "./preview-access.ts";

export { countAssigned, findPrincipals } from "./access-list.ts";

export type { AccessEntry, Principal } from "./access-list.ts";

export { addAccess, peopleRegistrationOf, readAccess, removeAccess } from "./access.ts";

export type { PeopleRegistration } from "./access.ts";

export type { Application, LoginProject, LoginState, LoginToDestroy, LoginToPlan, RegistrationState } from "./easy-auth.ts";

export type { MissingOwnership } from "./registration-owners.ts";

export { isPrerelease, isPublicVersion } from "./public-version.ts";

export { countedKinds, createdCounts, deletedCounts, phases, readStores, removedCounts, telemetryFactSchema } from "./telemetry.ts";

export type { CountedKind, CountedPlan, Phase, ReadStore, ResourceCounts, TelemetryFact, TelemetrySink } from "./telemetry.ts";
