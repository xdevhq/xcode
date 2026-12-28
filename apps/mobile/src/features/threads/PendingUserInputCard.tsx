import { Button } from "../../components/ui/Button";
import { QuestionAttachments } from "./QuestionAttachments";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@xcode/contracts";
import type { ThreadUserInputQuestion } from "@xcode/client-runtime/state/thread-requests";
import {
  markdownFieldsDirection,
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@xcode/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import { Platform, Pressable, View } from "react-native";
import { T, useGT } from "gt-react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { appAtomRegistry } from "../../state/atom-registry";
import { useLiveThreadLinkLabels } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import {
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
} from "@xcode/client-runtime/state/pending-user-input";
import type { PendingUserInput } from "@xcode/client-runtime/work-log/thread-feed";
import { projectPanelPath } from "@xcode/client-runtime/project-entry-path";

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly pendingUserInput: PendingUserInput;
  /** This question's free-text answer is typed in the composer instead of the card. */
  readonly composerAnswersQuestionId?: string | null;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: () => Promise<unknown>;
  readonly onDismiss: () => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(
      props.workspaceRoot,
      link.path,
      appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
    );
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        projectPanelPath(resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path),
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

/** The questions and answers; the live bar's request slot carries the title and collapse. */
export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const responseDisabled = !canRespond || isResponding;
  const setDirection = markdownFieldsDirection(
    props.pendingUserInput.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  return (
    <View className="gap-2.5">
      {!canRespond ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            The harness process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      ) : null}
      {props.pendingUserInput.questions.map((question) => {
        const draft = props.drafts[question.id];
        return (
          <View key={question.id} className="gap-2 pt-1">
            <QuestionText
              markdown={question.question}
              environmentId={props.environmentId}
              threadId={props.threadId}
              workspaceRoot={props.workspaceRoot}
              setDirection={setDirection}
              preserveSoftBreaks
            />
            {question.header.trim() && question.header.trim() !== question.question.trim() ? (
              <Text
                textRole="footnote"
                className="font-xcode-medium text-foreground-secondary"
                style={proseDirectionStyle(question.header, setDirection)}
              >
                {question.header}
              </Text>
            ) : null}
            {question.multiSelect ? (
              <Text textRole="footnote" className="text-foreground-secondary">
                <T>Select all that apply</T>
              </Text>
            ) : null}
            <ListSection>
              {question.options.map((option, index) => {
                const optionValue = option.value ?? option.label.trim();
                const selected = isPendingUserInputOptionSelected(question, draft, optionValue);
                const description =
                  option.description !== option.label ? option.description : undefined;
                return (
                  <View
                    key={optionValue}
                    className={index > 0 ? "border-t border-border-subtle" : undefined}
                  >
                    <Pressable
                      accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                      accessibilityState={{ checked: selected, disabled: responseDisabled }}
                      disabled={responseDisabled}
                      className={cn(
                        "min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle",
                        responseDisabled && "opacity-45",
                      )}
                      onPress={() =>
                        props.onSelectOption(
                          props.pendingUserInput.requestId,
                          question,
                          optionValue,
                        )
                      }
                    >
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text
                          textRole="body"
                          style={proseDirectionStyle(option.label, setDirection)}
                        >
                          {option.label}
                        </Text>
                        {description ? (
                          <Text
                            textRole="footnote"
                            className="text-foreground-secondary"
                            style={proseDirectionStyle(description, setDirection)}
                          >
                            {description}
                          </Text>
                        ) : null}
                      </View>
                      <View
                        accessibilityElementsHidden
                        importantForAccessibility="no-hide-descendants"
                        className="size-6 items-center justify-center"
                      >
                        {selected ? (
                          <SymbolView
                            name="checkmark"
                            size={18}
                            tintColorClassName="accent-primary-text"
                            type="monochrome"
                            weight="semibold"
                          />
                        ) : null}
                      </View>
                    </Pressable>
                    {option.preview ? (
                      <View className="px-4 pb-3">
                        <QuestionText
                          markdown={option.preview}
                          environmentId={props.environmentId}
                          threadId={props.threadId}
                          workspaceRoot={props.workspaceRoot}
                          setDirection={setDirection}
                          preserveSoftBreaks
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ListSection>
            {question.allowCustomAnswer !== false ? (
              <QuestionAttachments
                key={`${props.pendingUserInput.requestId}:${question.id}`}
                requestId={props.pendingUserInput.requestId}
                question={question}
                questions={props.pendingUserInput.questions}
                disabled={responseDisabled}
                value={draft?.customAnswer ?? ""}
                onChangeText={(value) =>
                  props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
                }
                onInputFocusChange={props.onInputFocusChange}
                hideTextField={question.id === props.composerAnswersQuestionId}
              />
            ) : null}
          </View>
        );
      })}
      <Button
        label={
          props.pendingUserInput.questions.length === 1 ? gt`Submit answer` : gt`Submit answers`
        }
        fullWidth
        tone={props.answers ? "primary" : "secondary"}
        disabled={!props.canOperateThread || responseDisabled || props.answers === null}
        onPress={() => void props.onSubmit()}
      />
      {props.pendingUserInput.dismissible ? (
        <Button
          label={gt`Dismiss without answering`}
          tone="text"
          disabled={isResponding}
          onPress={() => void props.onDismiss()}
        />
      ) : null}
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-tertiary">
          <T>This connection cannot submit answers.</T>
        </Text>
      ) : null}
    </View>
  );
}
