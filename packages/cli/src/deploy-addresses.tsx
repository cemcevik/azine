// A deploy's env keys that stand for another App's address: the question a first upload asks for each local URL, what each deploy does with
// those azine.json has, and the notices.

import { addressTargets, addressValues, isBrowserKey, localAddress, plain, planAddresses, targetOf } from "@azine/engine";

import { AnswerLine, answerLabelWidth, chooseInFlow, skip } from "./tui/questions.tsx";

import type { AddressedApp, AppAddress, AppEntry, AppRole, ArmClient, AzureEnv, EnvKey, Naming, Plan, PlannedAddress, Stage } from "@azine/engine";
import type { DeployNotice } from "./deploy-state.ts";
import type { Question } from "./tui/questions.tsx";
import type { ReactNode } from "react";

/** The keys of one App that stand for another App's address, by key name. */
export type AppAddresses = Record<string, AppAddress>;

/** An uploaded key whose value is a URL on this computer, the file it is in, and the Apps it may be. */
type AddressToAsk = { key: string; value: string; file: string; path?: string; targets: string[] };

/** What a person's answers hold of the addresses, by what the App is asked as (`askedAs`): the keys to ask, once its env files are chosen, and the App each stands for, null for none. */
export type AddressAnswers = { addressesToAsk?: Record<string, AddressToAsk[]>; addresses?: Record<string, Record<string, AppAddress | null>> };

/** The Apps of the Project as this deploy leaves them: azine.json's, with those it deploys as it deploys them, one it moves to another Target marked with its new App. */
export function addressedApps(linked: readonly AppEntry[], deploying: readonly (AddressedApp & { movedFrom?: string | undefined })[]): AddressedApp[] {
  const others = linked.flatMap((entry): AddressedApp[] => {
    if (deploying.some((app) => app.name === entry.name)) return [];

    const moved = deploying.find((app) => app.movedFrom === entry.name);

    return [moved === undefined ? entry : { ...entry, movedTo: moved.name }];
  });

  return [...others, ...deploying];
}

/** The uploaded keys to ask about: a local URL no framework puts in browser code, when another App can be called; none for a key azine.json already has as an address. `roleOf` tells the backends, offered first, and is read only when there is a key to ask about. */
export async function addressesToAsk(keys: readonly EnvKey[], app: AddressedApp, apps: readonly AddressedApp[], from: string, roleOf: (app: string) => Promise<AppRole | null>): Promise<AddressToAsk[]> {
  const asked = keys.flatMap((key): Omit<AddressToAsk, "targets">[] => {
    const local = isBrowserKey(key.name) || app.addresses?.[key.name] !== undefined ? null : localAddress(key.value);

    return local === null ? [] : [{ key: key.name, value: key.value.trim(), file: from === "." || key.file.includes("/") ? key.file : `${from}/${key.file}`, ...local }];
  });

  if (asked.length === 0) return [];

  const targets = addressTargets(await Promise.all(apps.map(async (entry) => ({ ...entry, role: await roleOf(entry.name) }))), app);

  return targets.length === 0 ? [] : asked.map((key) => ({ ...key, targets }));
}

/** The option for a URL that is none of the Project's Apps; no App has this name, as Azure's names hold no space. */
const notMine = "not mine";

/** `✓ DOTNET_ACTIONS_URL  api's address`. */
function addressLine(key: string, value: string): ReactNode {
  return <AnswerLine label={key.length > answerLabelWidth - 2 ? `${key}  ` : key} value={value} />;
}

/** The questions for one App's local URLs, one each, in the flow. `several`: other Apps are asked about too, so each question and its line name the App. `isHidden`: no value is shown, as none is uploaded. */
export function addressQuestions<T extends AddressAnswers>({ app, askedAs, several, isHidden = false }: { app: string; askedAs: string; several: boolean; isHidden?: boolean }, toAsk: readonly AddressToAsk[], reading: ReactNode): Question<T>[] {
  const line = (key: string, said: string) => addressLine(key, several ? `${plain(app)} · ${said}` : said);

  return toAsk.map(({ key, value, file, path, targets }): Question<T> => ({
    id: `address:${askedAs}:${key}`,
    reading,
    ask: (answers) =>
      Promise.resolve(
        chooseInFlow<T, string>(
          {
            title: `${plain(key)}${several ? ` for ${plain(app)}` : ""} in ${plain(file)} is ${isHidden ? "a URL on this computer" : plain(value)}. Which app is that?`,
            options: [
              ...targets.map((target) => ({ value: target, label: plain(target), detail: `${plain(app)} gets ${plain(target)}'s address in Azure, and in each Preview that Preview's own` })),
              { value: notMine, label: "Not one of my apps", detail: isHidden ? "whoever deploys a copy gives its value" : "upload the value as it is" },
            ],
            answered: (picked) => line(key, picked === notMine ? (isHidden ? "not one of my apps" : `${plain(value)}, as it is`) : `${plain(picked)}'s address`),
          },
          (picked) => ({ ...answers, addresses: { ...answers.addresses, [askedAs]: { ...answers.addresses?.[askedAs], [key]: picked === notMine ? null : { app: picked, ...(path !== undefined && { path }) } } } }),
        ),
      ),
  }));
}

/** The step before them in the flow: which keys there are to ask, known once the App's env files are. */
export function addressReading<T extends AddressAnswers>(askedAs: string, reading: ReactNode, find: (answers: T) => Promise<AddressToAsk[]>): Question<T> {
  return {
    id: `addresses:${askedAs}`,
    reading,
    async ask(answers) {
      const toAsk = await find(answers);

      if (toAsk.length === 0 && answers.addressesToAsk?.[askedAs] === undefined) return skip(answers);

      return skip({ ...answers, addressesToAsk: { ...answers.addressesToAsk, [askedAs]: toAsk } });
    },
  };
}

/** The answers that name an App. */
export function answeredAddresses(answers: Readonly<Record<string, AppAddress | null>> | undefined): AppAddresses {
  return Object.fromEntries(Object.entries(answers ?? {}).flatMap(([key, address]) => (address === null ? [] : [[key, address]])));
}

/** The notices of the local URLs a first upload takes as they are, where nobody was asked about them (`--yes`, or no terminal): nothing is guessed. */
export function localAddressNotices(app: string, toAsk: readonly AddressToAsk[]): DeployNotice[] {
  return toAsk.map((entry) => localAddressNotice(app, entry));
}

/** Notice `env-local-address`: a local URL uploaded as it is, with the command that makes it another App's address. */
function localAddressNotice(app: string, { key, value, file, path, targets }: AddressToAsk): DeployNotice {
  const [only] = targets;
  const target = targets.length === 1 && only !== undefined ? only : "<app>";

  return {
    kind: "env-local-address",
    message: `${key} in ${file} is ${value}, which ${app} can't reach in Azure; it is uploaded as it is. If it is ${targets.length === 1 ? target : `one of your apps (${targets.join(", ")})`}: azine env set ${key} --address-of ${target}${path ?? ""} --app ${app}`,
    app,
    key,
    targets: [...targets],
  };
}

/**
 * What this deploy does with the App's keys that stand for another App's
 * address, against the env it has in Azure (`running`: null for a new App).
 * In a Preview, a key whose value is the branch's own (`own`) keeps that value.
 */
export async function deployAddresses(at: { naming: Naming; stage: Stage; apps: readonly AddressedApp[] }, app: AddressedApp, running: () => Promise<AzureEnv | null>, own: () => Promise<readonly string[]>): Promise<PlannedAddress[]> {
  if (Object.keys(app.addresses ?? {}).length === 0) return [];

  const branchs = await own();
  const values = await addressValues(at.naming, at.stage, at.apps, app);

  return planAddresses(await running(), values.filter((value) => !branchs.includes(value.name)));
}

/** The notices of the Plan's addresses: a value someone changed in Azure, which the deploy leaves, and an App they stand for that isn't there yet. */
export async function addressNotices(arm: ArmClient, plan: Plan): Promise<DeployNotice[]> {
  const deploying = plan.apps ?? [plan.app];
  const preview = plan.stage.kind === "preview";
  const absent = new Map<string, Promise<boolean>>();

  // The Container App the address names, read only for an App this deploy leaves out.
  const isAbsent = (address: string) => {
    const name = new URL(address).hostname;
    const target = targetOf({});
    const known = absent.get(name) ?? target.servedImage(arm, { id: target.appId(`/subscriptions/${plan.subscription}/resourceGroups/${plan.resourceGroup}`, name), projectId: plan.projectId }).then((image) => image === null);

    absent.set(name, known);

    return known;
  };

  const notices = await Promise.all(
    plan.items.flatMap((item) => (item.addresses ?? []).map((entry) => ({ ...entry, caller: item.app ?? plan.app }))).map(async ({ name, app, address, action, caller }): Promise<DeployNotice[]> => {
      if (action === "changed-in-azure") {
        return [{ kind: "address-changed-in-azure", message: `${name} of ${caller} was changed in Azure, so this deploy leaves it as it is. To set it to ${app}'s address again: azine env set ${name} --address-of ${app}${pathOf(address)} --app ${caller}`, app: caller, key: name, target: app }];
      }

      if (deploying.includes(app) || !(await isAbsent(address))) return [];

      return [{ kind: "address-not-deployed", message: `${app} isn't ${preview ? "in this Preview" : "deployed"} yet, so ${caller} can't reach it at ${name}: azine deploy${preview ? " --preview" : ""} --app ${app}`, app: caller, key: name, target: app }];
    }),
  );

  return notices.flat();
}

/** The path after an address's host, "" for none. */
function pathOf(address: string): string {
  return /^http:\/\/[^/]+(\/.*)?$/.exec(address)?.[1] ?? "";
}
