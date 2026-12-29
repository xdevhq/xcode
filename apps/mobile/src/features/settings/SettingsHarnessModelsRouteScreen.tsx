import { useAtomValue } from "@effect/atom-react";
import {
  type CustomModelMode,
  supportsCustomModels,
  withCustomModels,
} from "@xcode/client-runtime/custom-model-editor";
import {
  classifyHarnessEnvironmentAccess,
  harnessEnvironmentUnavailableText,
  resolveRemoteOperateAccess,
} from "@xcode/client-runtime/harness-instance-settings";
import {
  favoriteModelPatch,
  forgetModelPatch,
  hideAllQuestion,
  hideModelsPatch,
  mentionModelPatch,
  listHarnessModels,
  moveHarnessModel,
  orderModelsPatch,
  harnessModelCounts,
  harnessModelsNote,
} from "@xcode/client-runtime/harness-models";
import type { EnvironmentId } from "@xcode/contracts/baseSchemas";
import type { HarnessInstanceId } from "@xcode/contracts";
import type { StaticScreenProps } from "@react-navigation/native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { environmentSession } from "../../state/session";
import { SettingsScreen } from "./components/SettingsScreen";
import { CustomModelSheet } from "./CustomModelSheet";
import { HarnessModelList } from "./HarnessModelList";
import type { SettingsTarget } from "./settings-environment-filter";
import { useHarnessModels } from "./useHarnessModels";

const isTarget = (environment: EnvironmentPresentation): environment is SettingsTarget =>
  environment.serverConfig !== null;

/** A harness's models: which the picker shows, their order, favorites and custom ones. */
export function SettingsHarnessModelsRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: HarnessInstanceId;
}>) {
  const { environmentId, instanceId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const access =
    environment === undefined
      ? null
      : classifyHarnessEnvironmentAccess({
          connectionPhase: environment.connection.phase,
          hasServerConfig: environment.serverConfig !== null,
          operateAccess: resolveRemoteOperateAccess({
            session: AsyncResult.getOrElse(session, () => null),
            isPending: session.waiting,
            hasError: session._tag === "Failure",
          }),
        });
  const usable = access?.kind === "editable" || access?.kind === "read-only";
  // Kept while the environment is away, so an open form stays and can be saved again.
  const [last, setLast] = useState<SettingsTarget | null>(null);
  if (
    usable &&
    environment !== undefined &&
    isTarget(environment) &&
    environment.serverConfig !== last?.serverConfig
  ) {
    setLast(environment);
  }
  const notice =
    environment === undefined || access === null
      ? {
          title: gt`Device unavailable`,
          description: gt`This environment is no longer saved on this device.`,
          error: null,
        }
      : access.kind === "editable" || access.kind === "read-only"
        ? null
        : harnessEnvironmentUnavailableText(access, environment, m);
  if (last === null) return <ModelsNotice {...(notice ?? { title: "", description: "" })} />;
  return (
    <HarnessModels
      key={`${environmentId}:${instanceId}`}
      environment={last}
      instanceId={instanceId}
      readOnly={access?.kind === "read-only"}
      notice={notice}
    />
  );
}

interface NoticeText {
  readonly title: string;
  readonly description: string;
  readonly error?: string | null;
}

function ModelsNotice({ title, description, error }: NoticeText) {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Models`} search={null}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-1 px-7 pt-4"
      >
        <Text className="text-base text-foreground">{title}</Text>
        <Text className="text-sm text-foreground-muted">{description}</Text>
        {error ? (
          <Text selectable className="text-sm text-foreground-muted">
            {error}
          </Text>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function HarnessModels(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: HarnessInstanceId;
  readonly readOnly: boolean;
  readonly notice: NoticeText | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, instanceId, notice } = props;
  const harness = useHarnessModels(environment, instanceId, props.readOnly);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<CustomModelMode | null>(null);
  const [held, setHeld] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  if (harness === null) {
    return (
      <ModelsNotice
        title={gt`This harness is no longer available on this device.`}
        description=""
      />
    );
  }
  const { description, lists, locks, harnesses, settings, saveInstance, write } = harness;
  const { driver } = description.row;
  const listing = listHarnessModels(lists, held, query);
  const saveCustomModels = (next: typeof lists.customModels) =>
    saveInstance(withCustomModels(description.instance, next));
  const hide = (slugs: ReadonlyArray<string>, hidden: boolean) =>
    void write(hideModelsPatch(instanceId, slugs, hidden));

  return (
    <>
      {notice !== null ? (
        <ModelsNotice {...notice} />
      ) : (
        <HarnessModelList
          query={query}
          onQuery={setQuery}
          listing={listing}
          counts={harnessModelCounts(lists.models, listing, m)}
          note={harnessModelsNote(locks, driver, environment.label, listing.rows, m)}
          canHide={locks.lists === null}
          canStar={locks.favorites === null}
          mentioned={lists.mentionedModels}
          onMention={(slug, enabled) => void write(mentionModelPatch(instanceId, slug, enabled))}
          customModels={supportsCustomModels(driver) ? locks.customModels === null : null}
          onAdd={() => setEditing({ kind: "add" })}
          onEdit={(slug) => {
            const entry = lists.customModels.find((model) => model.slug === slug);
            if (entry) setEditing({ kind: "edit", entry });
          }}
          onMove={(slug, to) => {
            const order = moveHarnessModel(listing.rows, slug, to);
            if (order !== null) void write(orderModelsPatch(instanceId, order));
          }}
          onHideAll={(hidden) => {
            const slugs = listing.builtIn.map(({ slug }) => slug);
            const apply = () => {
              setHeld(new Map());
              hide(slugs, hidden);
            };
            if (!hidden) {
              apply();
              return;
            }
            void Dialog.confirm({
              ...hideAllQuestion(slugs.length, environment.label, m),
              destructive: true,
              onConfirm: apply,
            });
          }}
          onHide={({ model, hidden }) => {
            // The row stays where it is until all are switched or the page opens again.
            setHeld((current) =>
              current.has(model.slug) ? current : new Map(current).set(model.slug, hidden),
            );
            hide([model.slug], !hidden);
          }}
          onStar={({ model, group }) =>
            void write(
              favoriteModelPatch(
                settings,
                harnesses,
                lists.favorites,
                instanceId,
                model.slug,
                group !== "favorite",
              ),
            )
          }
        />
      )}
      {editing === null ? null : (
        <CustomModelSheet
          mode={editing}
          driver={driver}
          environmentLabel={environment.label}
          connected={notice === null}
          lock={locks.customModels}
          models={lists.models}
          customModels={lists.customModels}
          onSave={saveCustomModels}
          onRemoved={(slug) => {
            const patch = forgetModelPatch(settings, harnesses, instanceId, lists, locks, slug);
            if (patch !== null) void write(patch);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
