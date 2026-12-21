const agentPrompt = `Set up Clickbox for this project's ClickHouse queries. Read https://github.com/KaiSpencer/clickbox/blob/main/docs/getting-started.md and https://github.com/KaiSpencer/clickbox/blob/main/docs/imports.md, then inspect the project's package manager, TypeScript configuration, SQL files and migrations first.

Use Node 24+ and install clickbox-cli as a dev dependency (npm install -D clickbox-cli or the project equivalent). For typed SQL imports, install the matching clickbox runtime and compatible client and compiler versions. Preview npx clickbox init --dry-run before changing the config. Preserve existing settings and migration tooling.

Verify a real query with npx clickbox check --offline using existing replayable migrations. If a read-only development CLICKBOX_URL is already configured, you can use --live instead. Never print credentials or apply database changes. Run the project's type check and summarize the changes, verification results and any missing prerequisites.`;
export function setup(root) {
  for (const button of root.querySelectorAll("[data-setup]")) {
    let timer;
    button.onclick = async () => {
      const text =
        button.dataset.setup === "agent"
          ? agentPrompt
          : button.querySelector("code").textContent;
      try {
        await navigator.clipboard.writeText(text);
        clearTimeout(timer);
        button.dataset.feedback = "Copied";
        timer = setTimeout(() => delete button.dataset.feedback, 1700);
      } catch {
        window.prompt("Copy this text", text);
      }
    };
  }
}
