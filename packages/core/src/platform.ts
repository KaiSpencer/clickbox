import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Layer from "effect/Layer";

// Migration discovery needs only filesystem and path operations.
export const platform = Layer.merge(NodeFileSystem.layer, NodePath.layer);
export type Platform = Layer.Success<typeof platform>;
