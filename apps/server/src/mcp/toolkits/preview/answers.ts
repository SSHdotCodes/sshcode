import {
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewAutomationResizeResult,
  PreviewAutomationStatus,
  type PreviewTabId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * What an agent reads back from the browser tools. It keeps each answer in its chat and pays for
 * it on every later request, so an answer holds what the agent can act on and did not know:
 * empty fields, other tabs after a navigation and its own input are left out.
 */
type Status = PreviewAutomationStatus;
type Tab = NonNullable<Status["tabs"]>[number];

const { fields: status } = PreviewAutomationStatus;
/** `you`: this agent's own tab. A person who takes it over is still named. */
const owner = Schema.optionalKey(Schema.Literals(["you", "agent", "human", "unclaimed"]));

/** The tab an answer is about. */
const tab = {
  notice: status.notice,
  available: Schema.optionalKey(Schema.Literal(false)),
  unavailableReason: status.unavailableReason,
  tabId: Schema.optionalKey(status.tabId),
  url: Schema.optionalKey(status.url),
  title: Schema.optionalKey(status.title),
  loading: Schema.optionalKey(Schema.Literal(true)),
  visible: Schema.optionalKey(Schema.Literal(true)),
  dialog: status.dialog,
  fileChooser: status.fileChooser,
  downloads: status.downloads,
};
export const PreviewTabAnswer = Schema.Struct({ ...tab, viewport: status.viewport });
export const PreviewStatusAnswer = Schema.Struct({
  ...tab,
  viewport: status.viewport,
  owner,
  profileId: Schema.optionalKey(Schema.String),
  otherTabs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        tabId: Schema.String,
        url: Schema.NullOr(Schema.String),
        openerTabId: Schema.optionalKey(Schema.String),
        owner,
        visible: Schema.optionalKey(Schema.Literal(true)),
        profileId: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  profiles: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.optionalKey(Schema.String),
        incognito: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  defaultProfileId: status.defaultProfileId,
});

const page = { notice: status.notice, url: Schema.optionalKey(Schema.String) };
/** An action that worked and has nothing else to say. */
export const PreviewDoneAnswer = Schema.Struct({
  ok: Schema.optionalKey(Schema.Literal(true)),
  ...page,
});
export const PreviewResizeAnswer = Schema.Struct({
  viewport: PreviewAutomationResizeResult.fields.viewport,
  ...page,
});

const ownerOf = (value: Pick<Tab, "owner" | "ownedByCaller">) =>
  value.owner === "agent" && value.ownedByCaller === true ? ("you" as const) : value.owner;

/** The tab itself. `named`: the agent said which one, so its id is not repeated. */
export const agentTab = (
  result: Status,
  options: { readonly named: boolean; readonly viewport: boolean },
): typeof PreviewTabAnswer.Type => ({
  ...(result.notice === undefined ? {} : { notice: result.notice }),
  ...(result.available ? {} : { available: false }),
  ...(result.unavailableReason === undefined
    ? {}
    : { unavailableReason: result.unavailableReason }),
  ...(result.tabId === null
    ? { tabId: null }
    : {
        ...(options.named ? {} : { tabId: result.tabId }),
        url: result.url,
        ...(result.title ? { title: result.title } : {}),
        ...(result.loading ? { loading: true } : {}),
        ...(result.visible ? { visible: true } : {}),
        ...(options.viewport && result.viewport ? { viewport: result.viewport } : {}),
      }),
  ...(result.dialog ? { dialog: result.dialog } : {}),
  ...(result.fileChooser ? { fileChooser: result.fileChooser } : {}),
  ...(result.downloads?.length ? { downloads: result.downloads } : {}),
});

const agentOtherTab = (other: Tab) => {
  const from = ownerOf(other);
  return {
    tabId: other.tabId,
    url: other.url,
    ...(other.openerTabId === undefined ? {} : { openerTabId: other.openerTabId }),
    ...(from === undefined ? {} : { owner: from }),
    ...(other.visible ? { visible: true as const } : {}),
    ...(other.profileId === undefined ? {} : { profileId: other.profileId }),
  };
};

/** Every tab in the chat, whose it is, and the profiles a new one can open with. */
export const agentStatus = (
  result: Status,
  tabId: PreviewTabId | undefined,
): typeof PreviewStatusAnswer.Type => {
  const from = result.control === undefined ? undefined : ownerOf(result.control);
  const others = (result.tabs ?? []).filter((other) => other.tabId !== result.tabId);
  const profileId = result.tabs?.find((other) => other.tabId === result.tabId)?.profileId;
  return {
    ...agentTab(result, { named: tabId !== undefined, viewport: true }),
    ...(result.tabId === null || from === undefined ? {} : { owner: from }),
    ...(profileId === undefined ? {} : { profileId }),
    ...(others.length === 0 ? {} : { otherTabs: others.map(agentOtherTab) }),
    ...(result.profiles === undefined
      ? {}
      : {
          profiles: result.profiles.map(({ id, name, incognito }) => ({
            id,
            ...(name.toLowerCase() === id ? {} : { name }),
            ...(incognito && id !== INCOGNITO_BROWSER_PROFILE_ID ? { incognito } : {}),
          })),
        }),
    ...(result.defaultProfileId === undefined ? {} : { defaultProfileId: result.defaultProfileId }),
  };
};
