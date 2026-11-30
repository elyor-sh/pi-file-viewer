import { execSync } from "node:child_process";

let version;
try {
	version = execSync("npm --version", { encoding: "utf8" }).trim();
} catch (error) {
	console.error("Could not determine the npm version:", error);
	process.exit(1);
}

const [major, minor] = version.split(".").map(Number);

if (major < 11 || (major === 11 && minor < 5)) {
	console.error(`npm 11.5+ is required for OIDC publishing (found ${version})`);
	process.exit(1);
}

console.log(`npm ${version} supports OIDC publishing`);
