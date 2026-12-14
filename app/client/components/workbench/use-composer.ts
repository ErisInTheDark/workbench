/*
 * Exports:
 * - default useComposer: one composer's input draft, saved and cleared at its owner's address; `.questionnaire` binds a
 *   thread's pending questionnaire and its answer draft; `.waitingQuestionnaires` binds a thread's composer-paged questionnaires
 *   (open background ones and kept cancelled ones) to their drafts and answers; `.references` attaches references and dropped
 *   files to any thread's composer;
 *   `.send` sends a composer's message, carrying a launched draft's view and url on to its thread; `.settings` applies
 *   composer settings.
 *   Drafts and requests are read through getters with a content key for dependencies; draft identities change only
 *   with their content. Failed writes report to the shell banner, then rethrow.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type {
  ThreadPayload, WorkbenchComposerInputDraft, WorkbenchComposerSettings, WorkbenchQuestionnaireDraft,
  WorkbenchSendThreadMessageOptions, WorkbenchSubmitUserInputRequestOptions, WorkbenchThreadComposerAttachmentDraft,
  WorkbenchUserInputResponse,
} from "workbench-shared/types";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchQuestionnaireDraftSource } from "workbench-shared/state/workbench-client-state";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import { createWorkbenchTextInput } from "workbench-shared/workbench/provider/provider-input";
import type { ThreadWaitingQuestionnaire } from "./thread-view/ThreadQuestionnairePanel";
import { questionnaireDraftResponse } from "./thread-view/questionnaire-draft-response";
import { keptQuestionnaireMessage, questionnaireTodo, sortWaitingQuestionnaires } from "./thread-view/waiting-questionnaires";
import {
  createHomeThreadRoute, createLogicalExistingThreadRoute, createPinnedThreadRoute, createThreadRoute,
  isSameWorkbenchRoute, isWorkbenchRouteOwnerOfThread,
} from "workbench-shared/workbench/navigation/workbench-route";
import { isThreadStatusActive } from "./thread-attention";
import { ThreadMessageNotSentError } from "../../workbench/thread/thread-message-submission";
import { ThreadViewKeysContext } from "../../workbench/thread/ThreadViewKeys";
import type WorkbenchComposerProfileController from "../../workbench/state/WorkbenchComposerProfileController";
import type { PresentationDraftReference } from "workbench-shared/state/workbench-presentation-state";
import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { DraftIdSchema, ProjectIdSchema, ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadRouteTarget as WorkbenchThreadTarget } from "workbench-shared/workbench/thread/thread-state";
import { readWorkbenchRoute } from "../../workbench/navigation/use-workbench-route";
import { useWorkbenchNavigate } from "../../workbench/navigation/use-workbench-project-navigation";
import type { DraftUpdate } from "./thread-view/DraftSessionController";
import {
  attachComposerDraftReference, clearComposerDraft, clearQuestionnaireDraft, presentationDraftToInput,
  readComposerDraft, resolveComposerDraftTarget, saveComposerDraft, saveQuestionnaireDraft,
  type ComposerDraftTargetContext,
} from "../../workbench/state/draft-persistence";
import type WorkbenchClientStateController from "../../workbench/state/WorkbenchClientStateController";
import { buildPendingUserInputRequestSubmissionOptions } from "./thread-view/thread-user-input-request-submission";
import { useThread } from "./use-thread";
import { useTranscript } from "./use-transcript";
import { useWorkbenchClientController, type WorkbenchClientController } from "./workbench-client-context";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "./workbench-client-state-context";
import { useWorkbenchComposerProfiles } from "./WorkbenchComposerProfileContext";
import { useWorkbenchShellError } from "./workbench-shell-error-context";

type Mounted = WorkbenchClientController["mounted"];
type ThreadController = ReturnType<typeof useThread>;
interface Retained<Value> { value: Value; key: number }

const noSubscription = () => () => {};

/** Client state plus the late-landing owner and presentation facts drafts are resolved through. */
function useDraftSources(mounted: Mounted, state: WorkbenchClientStateController) {
  const presentation = mounted?.presentationClient ?? null;
  return useCallback((listener: () => void) => {
    const unsubscribers = [
      state.subscribe(listener),
      mounted?.subscribeChanges(listener) ?? noSubscription(),
      presentation?.subscribe(listener) ?? noSubscription(),
    ];
    return () => { for (const unsubscribe of unsubscribers) unsubscribe(); };
  }, [mounted, presentation, state]);
}

/** A read whose value keeps its identity, and whose key holds, until its content changes. */
function useRetained<Value>(subscribe: (listener: () => void) => () => void, read: () => Value): Retained<Value> {
  const kept = useRef<Retained<Value> | null>(null);
  const snapshot = useCallback(() => {
    const next = read();
    if (kept.current && areDeeplyEqual(kept.current.value, next)) return kept.current;
    kept.current = { value: next, key: (kept.current?.key ?? 0) + 1 };
    return kept.current;
  }, [read]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function useReportedWrite() {
  const report = useWorkbenchShellError();
  return useCallback(async <Result>(write: () => Promise<Result>, fallback: string) => {
    try {
      return await write();
    } catch (error) {
      report?.(error instanceof Error ? error.message : fallback);
      throw error;
    }
  }, [report]);
}

/** Every composer draft destination resolves through the url, owners and profiles as they are when it is written. */
function useComposerDraftTargets() {
  const client = useWorkbenchClientController();
  const state = useWorkbenchClientStateController();
  const navigate = useWorkbenchNavigate();
  const profilesFor = useWorkbenchComposerProfiles.registry();
  const context = useMemo<ComposerDraftTargetContext>(() => ({
    threadDraftIdentityFor: threadId => client.mounted?.threadDraftIdentityFor(threadId) ?? null,
    draftLocationFor: draftId => client.mounted?.draftLocationFor(draftId) ?? null,
    presentation: client.mounted?.presentationClient ?? null,
    listingRows: () => client.mounted?.threadSidebar.getListing?.().rows ?? [],
    currentThread: () => client.mounted?.threadRuntime.getSnapshot().currentThread ?? null,
    route: () => readWorkbenchRoute(client, state),
    navigate: route => navigate(route, { replace: true }),
    profilesFor: daemonId => profilesFor?.(daemonId) ?? null,
  }), [client, navigate, profilesFor, state]);
  return useCallback((projectId: string, threadId: string, target: WorkbenchThreadTarget | null) =>
    resolveComposerDraftTarget(context, projectId, threadId, target ?? undefined), [context]);
}

export default function useComposer(projectId: string, threadId: string, target: WorkbenchThreadTarget | null) {
  const client = useWorkbenchClientController();
  const state = useWorkbenchClientStateController();
  const subscribe = useDraftSources(client.mounted, state);
  const targetKind = target?.kind ?? null;
  const draftId = target?.kind === "draft" ? target.draftId : null;
  const read = useCallback((): WorkbenchComposerInputDraft | null => {
    if (draftId) {
      const presentation = client.mounted?.presentationClient;
      return presentation ? presentationDraftToInput(presentation, draftId) : null;
    }
    if (targetKind !== "provider" && targetKind !== "subagent") return null;
    return readComposerDraft(state.getSnapshot().records, client.mounted?.threadDraftIdentityFor(threadId) ?? null);
  }, [client.mounted, draftId, state, targetKind, threadId]);
  const draft = useRetained(subscribe, read);
  const resolveTarget = useComposerDraftTargets();
  const reported = useReportedWrite();
  const latestTarget = useRef(target);
  latestTarget.current = target;
  const save = useCallback((update: DraftUpdate<WorkbenchComposerInputDraft>,
    options: { reason: "autosave" | "submission" | "retarget"; detached: boolean }) => reported(() =>
    saveComposerDraft(state, resolveTarget(projectId, threadId, latestTarget.current), update, options),
  "Unable to save composer draft."), [projectId, reported, resolveTarget, state, threadId]);
  const clear = useCallback(() => reported(() =>
    clearComposerDraft(state, resolveTarget(projectId, threadId, latestTarget.current)),
  "Unable to clear composer draft."), [projectId, reported, resolveTarget, state, threadId]);
  const getDraft = useCallback(() => draft.value, [draft]);
  return useMemo(() => ({ draftKey: draft.key, getDraft, save, clear }), [clear, draft.key, getDraft, save]);
}

/** `thread` is the caller's `useThread(projectId, target)`; its store carries the pending request and answer actions. */
useComposer.questionnaire = function useComposerQuestionnaire(
  projectId: string, target: WorkbenchThreadTarget | null, thread: ThreadController,
) {
  const client = useWorkbenchClientController();
  const state = useWorkbenchClientStateController();
  const { pending: request } = useThread.questionnaire(thread.store);
  const { transcript, turns } = useTranscript.turns(thread.store);
  const threadId = target && "threadId" in target ? target.threadId : null;
  const existingThread = target?.kind === "provider" || target?.kind === "subagent";
  const requestKey = request?.requestKey ?? "";
  const resolveIdentity = useCallback(() => {
    if (!threadId || !requestKey) return null;
    const owner = existingThread ? client.mounted?.threadDraftIdentityFor(threadId) : {
      daemonRegistrationId: state.daemonRegistrationId, projectId: ProjectIdSchema.parse(projectId), threadId,
    };
    return owner ? { ...owner, requestKey } : null;
  }, [client.mounted, existingThread, projectId, requestKey, state, threadId]);
  const subscribe = useDraftSources(client.mounted, state);
  const read = useCallback(() => {
    const identity = resolveIdentity();
    return identity ? state.records("questionnaireDraft").find(record => record.daemonRegistrationId === identity.daemonRegistrationId
      && record.projectId === identity.projectId && record.threadId === identity.threadId
      && record.requestKey === identity.requestKey)?.value ?? null : null;
  }, [resolveIdentity, state]);
  const draft = useRetained(subscribe, read);
  const reported = useReportedWrite();
  const save = useCallback((update: (draft: WorkbenchQuestionnaireDraft) => WorkbenchQuestionnaireDraft) => reported(() => {
    if (!requestKey || !threadId) throw new Error("The questionnaire is no longer available.");
    return saveQuestionnaireDraft(state, resolveIdentity, update);
  }, "Unable to save questionnaire draft."), [reported, requestKey, resolveIdentity, state, threadId]);
  const clear = useCallback(() => reported(async () => {
    if (threadId) await clearQuestionnaireDraft(state, resolveIdentity);
  }, "Unable to clear questionnaire draft."), [reported, resolveIdentity, state, threadId]);
  const latest = useRef({ request, transcript, turns, actions: thread.actions });
  latest.current = { request, transcript, turns, actions: thread.actions };
  const submit = useCallback(async (response: WorkbenchUserInputResponse, options?: WorkbenchSubmitUserInputRequestOptions) => {
    const { request: pending, transcript: loadedTranscript, turns: loadedTurns, actions } = latest.current;
    if (!pending) throw new Error("The questionnaire is no longer available.");
    const loaded = "projection" in loadedTranscript && loadedTranscript.projection ? loadedTurns : null;
    const supplementalInput = options?.supplementalInput
      ? await Promise.all(options.supplementalInput.map(item => state.resolveDraftInput(item)))
      : undefined;
    await actions.submitQuestionnaire(response, {
      ...buildPendingUserInputRequestSubmissionOptions(loaded, pending),
      ...options,
      ...(supplementalInput ? { supplementalInput } : {}),
    });
  }, [state]);
  const getRequest = useCallback(() => latest.current.request, []);
  const getDraft = useCallback(() => draft.value, [draft]);
  return useMemo(() => ({ requestKey, getRequest, draftKey: draft.key, getDraft, save, clear, submit }),
    [clear, draft.key, getDraft, getRequest, requestKey, save, submit]);
};

function questionnaireDraftSource(questionnaire: WorkbenchBackgroundQuestionnaire): WorkbenchQuestionnaireDraftSource {
  return {
    askedAfterItemId: questionnaire.askedAfterItemId,
    questions: questionnaire.request.questions.map(({ id, header, question, options }) => ({
      id, header, question, options: options.map(({ label, description }) => ({ label, description })),
    })),
  };
}

/**
 * The composer's waiting questionnaires for an existing thread (`thread` is the caller's `useThread`): open background ones,
 * whose drafts carry their questions and which the user can set aside, and cancelled ones kept for a typed answer.
 * Kept-worthless drafts are deleted.
 */
useComposer.waitingQuestionnaires = function useWaitingQuestionnaires(
  threadId: string, thread: ThreadController,
): ThreadWaitingQuestionnaire[] {
  const client = useWorkbenchClientController();
  const state = useWorkbenchClientStateController();
  const background = thread.head?.backgroundQuestionnaires ?? null;
  const pendingRequestKey = useThread.questionnaire(thread.store).pending?.requestKey ?? null;
  const subscribe = useDraftSources(client.mounted, state);
  const readDrafts = useCallback(() => {
    const owner = client.mounted?.threadDraftIdentityFor(threadId);
    return owner ? state.records("questionnaireDraft").flatMap(({ daemonRegistrationId, projectId, requestKey, threadId: draftThreadId, value }) =>
      daemonRegistrationId === owner.daemonRegistrationId && projectId === owner.projectId && draftThreadId === owner.threadId
        && value.source ? [{ requestKey, value }] : []) : [];
  }, [client.mounted, state, threadId]);
  const drafts = useRetained(subscribe, readDrafts).value;
  const [submitted, setSubmitted] = useState<ReadonlySet<string>>(() => new Set());
  // Unknown until the thread's runtime arrives: nothing shows and nothing is deleted before then.
  const sorted = useMemo(() => background
    ? sortWaitingQuestionnaires({ background, drafts, pendingRequestKey, submitted })
    : null, [background, drafts, pendingRequestKey, submitted]);
  const reported = useReportedWrite();
  const identityFor = useCallback((requestKey: string) => () => {
    const owner = client.mounted?.threadDraftIdentityFor(threadId);
    return owner ? { ...owner, requestKey } : null;
  }, [client.mounted, threadId]);
  const actions = useRef(thread.actions);
  actions.current = thread.actions;
  const staleKey = sorted?.stale.join("\n") ?? "";
  useEffect(() => {
    for (const requestKey of staleKey ? staleKey.split("\n") : []) {
      void clearQuestionnaireDraft(state, identityFor(requestKey))
        .catch((error: unknown) => console.error("Deleting a questionnaire draft failed.", error));
    }
  }, [identityFor, staleKey, state]);

  return useMemo(() => {
    if (!sorted) return [];
    const draftOf = (requestKey: string) => drafts.find(draft => draft.requestKey === requestKey)?.value ?? null;
    const markSubmitted = (requestKey: string, on: boolean) => setSubmitted(current => {
      const next = new Set(current);
      if (on) next.add(requestKey);
      else next.delete(requestKey);
      return next;
    });
    const resolveInput = (input: readonly UserInput[] | undefined) => Promise.all((input ?? []).map(item => state.resolveDraftInput(item)));
    const clear = (requestKey: string) => reported(() => clearQuestionnaireDraft(state, identityFor(requestKey)),
      "Unable to clear questionnaire draft.");
    const open = sorted.open.map((questionnaire): ThreadWaitingQuestionnaire => ({
      key: questionnaire.requestKey,
      request: questionnaire.request,
      state: "background",
      askedAfterItemId: questionnaire.askedAfterItemId,
      draft: draftOf(questionnaire.requestKey),
      onDraftChange: update => reported(() => saveQuestionnaireDraft(state, identityFor(questionnaire.requestKey), update,
        questionnaireDraftSource(questionnaire)), "Unable to save questionnaire draft."),
      onDraftClear: () => clear(questionnaire.requestKey),
      onSubmit: async (response, options) => {
        markSubmitted(questionnaire.requestKey, true);
        try {
          const supplementalInput = options.supplementalInput ? await resolveInput(options.supplementalInput) : undefined;
          await actions.current.submitQuestionnaire(response, {
            ...options, ...(supplementalInput ? { supplementalInput } : {}), requestKey: questionnaire.requestKey,
          });
        } catch (error) {
          markSubmitted(questionnaire.requestKey, false);
          throw error;
        }
      },
      // Setting it aside ends it on the daemon, which tells the agent quietly; a draft left behind clears like an answered one's.
      onConvertToTodo: () => {
        const draft = draftOf(questionnaire.requestKey);
        const response = draft ? questionnaireDraftResponse(questionnaire.request, draft) : { answers: {} };
        void reported(async () => {
          await actions.current.setAsideQuestionnaire(questionnaire.requestKey, {
            outcome: "todo", todo: questionnaireTodo(questionnaire.request, response),
          });
          if (draft) await clearQuestionnaireDraft(state, identityFor(questionnaire.requestKey));
        }, "Unable to turn the question into a todo.").catch(() => {});
      },
      onDismiss: () => {
        void reported(async () => {
          await actions.current.setAsideQuestionnaire(questionnaire.requestKey, { outcome: "dismissed" });
          if (draftOf(questionnaire.requestKey)) await clearQuestionnaireDraft(state, identityFor(questionnaire.requestKey));
        }, "Unable to dismiss the question.").catch(() => {});
      },
    }));
    const kept = sorted.kept.map((questionnaire): ThreadWaitingQuestionnaire => ({
      key: questionnaire.requestKey,
      request: questionnaire.request,
      state: "kept",
      askedAfterItemId: questionnaire.askedAfterItemId,
      draft: questionnaire.draft,
      onDraftChange: update => reported(() => saveQuestionnaireDraft(state, identityFor(questionnaire.requestKey), update),
        "Unable to save questionnaire draft."),
      onDraftClear: () => clear(questionnaire.requestKey),
      onSubmit: async (response, options) => {
        await actions.current.send([
          createWorkbenchTextInput(keptQuestionnaireMessage(questionnaire.request, response)),
          // The thread resolves attachments itself, showing the message as uploading while its files deliver.
          ...options.supplementalInput ?? [],
        ], options.activatedSkillPaths ? { activatedSkillPaths: options.activatedSkillPaths } : undefined);
      },
      onConvertToTodo: () => {
        const response = questionnaireDraftResponse(questionnaire.request, questionnaire.draft);
        void reported(async () => {
          await actions.current.addTodo(questionnaireTodo(questionnaire.request, response), false);
          await clearQuestionnaireDraft(state, identityFor(questionnaire.requestKey));
        }, "Unable to turn the question into a todo.").catch(() => {});
      },
      onDismiss: () => { void clear(questionnaire.requestKey).catch(() => {}); },
    }));
    return [...open, ...kept];
  }, [drafts, identityFor, reported, sorted, state]);
};

/**
 * Send a composer's message. Drafts wait for their profile selection, launch, and move the url from the draft to its
 * new thread (or, staying in create, to a fresh draft in the same view); existing threads send through their store.
 * `fallbackProfiles` serves threads whose daemon is not known yet.
 */
useComposer.send = function useComposerSend(fallbackProfiles: WorkbenchComposerProfileController) {
  const client = useWorkbenchClientController();
  const state = useWorkbenchClientStateController();
  const navigate = useWorkbenchNavigate();
  const profilesFor = useWorkbenchComposerProfiles.registry();
  const viewKeys = useContext(ThreadViewKeysContext);
  return useCallback(async (thread: ThreadPayload, input: UserInput[], options?: WorkbenchSendThreadMessageOptions) => {
    const controls = client.controls;
    if (!controls) throw new ThreadMessageNotSentError();
    const currentRoute = () => readWorkbenchRoute(client, state);
    const submittedRoute = currentRoute();
    const sourceContext = client.mounted?.threadContextFor(thread.id) ?? client.mounted?.draftContextFor(thread.id);
    const profiles = (sourceContext && profilesFor?.(sourceContext.daemonId)) || fallbackProfiles;
    const isActiveSteer = !thread.isDraft && isThreadStatusActive(thread.status);
    if (options?.composerProfileSlot && !isActiveSteer) {
      await profiles.waitForSelection(options.composerProfileSlot);
      if (options.selectThread !== false && !isSameWorkbenchRoute(currentRoute(), submittedRoute)) {
        throw new ThreadMessageNotSentError();
      }
      thread = profiles.resolveThread(options.composerProfileSlot, thread);
    }
    const submittedOptions = isActiveSteer ? { ...options, composerProfileSlot: undefined } : options;
    if (!thread.isDraft) return await controls.sendThreadMessage(thread, input, submittedOptions);
    const draftThread = thread;
    const showLaunchedThread = (launched: Pick<ThreadPayload, "id" | "harness">) => {
      const route = currentRoute();
      if (launched.id === draftThread.id || !isWorkbenchRouteOwnerOfThread(route, draftThread.id, true)) return;
      if (route.logical) {
        navigate(createLogicalExistingThreadRoute(route.logical.projectId,
          { kind: "provider", threadId: ThreadReferenceSchema.parse(launched.id) },
          route.logical.browseLocation ?? null), { replace: true });
        return;
      }
      const ownerProjectId = route.threadOwnerProjectId || route.projectId;
      navigate(!route.projectId
        ? createHomeThreadRoute(ownerProjectId, launched.id)
        : ownerProjectId === route.projectId
          ? createThreadRoute(route.projectId, launched.id)
          : createPinnedThreadRoute(route.projectId, ownerProjectId, launched.id), { replace: true });
    };
    const continueCreating = () => {
      const ownsDraft = isWorkbenchRouteOwnerOfThread(currentRoute(), draftThread.id, true)
        && client.mounted?.threadRuntime.getSnapshot().currentThread?.id === draftThread.id;
      if (!ownsDraft) return;
      const nextId = DraftIdSchema.parse(crypto.randomUUID());
      viewKeys?.carry(draftThread.id, nextId);
      const nextRoute = controls.continueThreadCreation(DraftIdSchema.parse(draftThread.id), nextId);
      if (nextRoute) navigate(nextRoute, { replace: true });
      else viewKeys?.forget(nextId);
    };
    // Drafts launch with their saved attachments.
    return await controls.sendThreadMessage(thread, input, {
      ...submittedOptions,
      onThreadLaunched: launched => {
        if (options?.stayInCreate) {
          continueCreating();
        } else {
          viewKeys?.carry(draftThread.id, launched.id);
          showLaunchedThread(launched);
        }
        options?.onThreadLaunched?.(launched);
      },
    });
  }, [client, fallbackProfiles, navigate, profilesFor, state, viewKeys]);
};

/** Apply a composer's settings; a draft changing provider also remembers that provider for the next new thread. */
useComposer.settings = function useComposerSettings() {
  const client = useWorkbenchClientController();
  const state = useWorkbenchClientStateController();
  const reported = useReportedWrite();
  return useCallback((threadId: string, settings: WorkbenchComposerSettings) => {
    const current = client.mounted?.threadRuntime.getSnapshot().currentThread;
    if (current?.id === threadId && current.isDraft && current.harness !== settings.harness) {
      void reported(() => state.put({ kind: "globalPreference", preference: { key: "harness", value: settings.harness } }),
        "Unable to remember the provider.").catch(() => undefined);
    }
    client.controls?.setCurrentThreadComposerSettings(threadId, settings);
  }, [client, reported, state]);
};

/** Edit any thread's composer draft without opening it: attach dropped references, or append dropped prompt text. */
useComposer.references = function useComposerReferences() {
  const state = useWorkbenchClientStateController();
  const canAttach = useWorkbenchClientState(snapshot =>
    snapshot.schemaVersion >= appStateReleases.composerDraftReferences.version);
  const resolveTarget = useComposerDraftTargets();
  const reported = useReportedWrite();
  const edit = useCallback((ownerProjectId: string, target: WorkbenchThreadTarget,
    change: (draft: WorkbenchComposerInputDraft) => WorkbenchComposerInputDraft) => reported(async () => {
    if (target.kind === "new") throw new Error("Dropping needs a concrete thread composer.");
    const threadId = target.kind === "draft" ? target.draftId : target.threadId;
    await saveComposerDraft(state, resolveTarget(ownerProjectId, threadId, target), change, { reason: "autosave", detached: true });
  }, "Unable to save composer draft."), [reported, resolveTarget, state]);
  const attach = useCallback((ownerProjectId: string, target: WorkbenchThreadTarget, reference: PresentationDraftReference) => {
    if (state.getSnapshot().schemaVersion < appStateReleases.composerDraftReferences.version) {
      return Promise.reject(new Error("Restart Workbench to attach references to an existing thread."));
    }
    return edit(ownerProjectId, target, draft => attachComposerDraftReference(draft, reference));
  }, [edit, state]);
  const appendText = useCallback((ownerProjectId: string, target: WorkbenchThreadTarget, append: (text: string) => string) =>
    edit(ownerProjectId, target, draft => ({ ...draft, text: append(draft.text) })), [edit]);
  const attachFiles = useCallback((ownerProjectId: string, target: WorkbenchThreadTarget,
    attachments: readonly WorkbenchThreadComposerAttachmentDraft[]) =>
    edit(ownerProjectId, target, draft => ({ ...draft, attachments: [...draft.attachments, ...attachments] })), [edit]);
  return useMemo(() => ({ canAttach, attach, appendText, attachFiles }), [appendText, attach, attachFiles, canAttach]);
};
