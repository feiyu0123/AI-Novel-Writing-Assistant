import {workspaceMode,platformStore} from "../../../platform/deployment/workspace";
import { DatabaseSecretStore } from "./DatabaseSecretStore";

export const secretStore = workspaceMode ? platformStore : new DatabaseSecretStore();

export type {
  SecretStore,
  SecretStoreListOptions,
  SecretStoreRecord,
  SecretStoreWriteInput,
} from "./SecretStore";
