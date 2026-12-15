import { fileURLToPath } from "node:url"
import { componentConfig } from "../app/component-testing/config"

export default componentConfig(fileURLToPath(new URL(".", import.meta.url)))
