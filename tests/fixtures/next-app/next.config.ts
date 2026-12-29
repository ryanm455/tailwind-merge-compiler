import { fileURLToPath } from "node:url"
import { withTailwindMergeCompiler } from "../../../src/integrations/next"

const root = fileURLToPath(new URL(".", import.meta.url))

export default withTailwindMergeCompiler(
  {},
  {
    loader: fileURLToPath(new URL("./.twmc/loader.cjs", import.meta.url)),
    cnModule: "src/lib/utils.ts",
    exportName: "cn",
    tsConfigFilePath: "tsconfig.json",
    root,
  },
)