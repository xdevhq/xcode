import { makeSecretProviderDefinitionRegistry } from "@xcode/secret-provider-core/shared/definition";
import * as OnePassword from "@xcode/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
