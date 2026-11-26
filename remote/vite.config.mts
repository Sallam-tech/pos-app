import { fileURLToPath } from "node:url";
import react from "../web/node_modules/@vitejs/plugin-react/dist/index.js";
const web = (p: string) => fileURLToPath(new URL("../web/node_modules/" + p, import.meta.url));
// Built with the reviewed web toolchain; no separate install. Relative base so the packaged app loads from file://.
export default ({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  plugins: [react()],
  resolve: { alias: { react: web("react"), "react-dom": web("react-dom") } },
  build: { outDir: "dist", emptyOutDir: true, target: "chrome140", sourcemap: false },
});
