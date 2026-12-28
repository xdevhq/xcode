import { useGT } from "gt-react-native";
import { verificationRequiredFor } from "../connection/verified-route";
import { SecureWebView } from "../native/secureWebView";
import { useState } from "react";
import { View } from "react-native";
import { FilePreviewLoading, FilePreviewNotice } from "../features/files/FilePreviewFeedback";
import { useVerifiedLocalAsset } from "../lib/useVerifiedLocalAsset";
import { webViewDecelerationRate } from "../lib/webViewDecelerationRate";

export interface PdfPreviewProps {
  readonly uri: string;
  /** Mints a fresh URL for Retry, since a reconnect can move the environment to a new address. */
  readonly refreshUri?: () => Promise<string | null>;
  /** The URI is already a downloaded copy of a verified asset. */
  readonly verifiedLocal?: boolean;
  /** Android: replaces the error when the URL serves something else, such as a web page. */
  readonly onNotPdf?: (error: unknown) => void;
}

export function PdfPreview(props: PdfPreviewProps) {
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const downloaded = useVerifiedLocalAsset(props.verifiedLocal ? null : props.uri);
  const local = props.verifiedLocal ? { status: "ready" as const, uri: props.uri } : downloaded;
  const verified = props.verifiedLocal || verificationRequiredFor(props.uri);
  if (local.status === "failed")
    return (
      <FilePreviewNotice title={gt`Could not load PDF`}>
        {gt`The PDF could not be downloaded.`}
      </FilePreviewNotice>
    );
  if (local.status !== "ready")
    return <FilePreviewLoading message={gt`Loading PDF...`} background="card" />;
  return (
    <View className="flex-1 bg-card">
      {error ? <FilePreviewNotice title={gt`Could not load PDF`}>{error}</FilePreviewNotice> : null}
      <SecureWebView
        verified={verified}
        onFenceError={() => setError(gt`The PDF could not be loaded.`)}
        source={{ uri: local.uri }}
        javaScriptEnabled={!verified}
        originWhitelist={["*"]}
        automaticallyAdjustContentInsets={false}
        decelerationRate={webViewDecelerationRate}
        contentInsetAdjustmentBehavior="never"
        startInLoadingState
        onError={(event) =>
          setError(event.nativeEvent.description || gt`The PDF could not be loaded.`)
        }
        onHttpError={(event) =>
          setError(gt`The server returned HTTP ${{ statusCode: event.nativeEvent.statusCode }}.`)
        }
        renderLoading={() => <FilePreviewLoading message={gt`Loading PDF...`} background="card" />}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
