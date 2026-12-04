import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
	config?: { coverageThreshold?: unknown };
};
const configured = packageJson.config?.coverageThreshold;
if (typeof configured !== "number" || configured <= 0 || configured > 100) {
	console.error("package.json config.coverageThreshold must be a number in (0, 100]");
	process.exit(1);
}
const threshold = configured;

interface FileCoverage {
	lf: number;
	lh: number;
}

function walk(dir: string): string[] {
	const files: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) files.push(...walk(full));
		else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
			files.push(full);
		}
	}
	return files;
}

function parseLcov(text: string): Map<string, FileCoverage> {
	const records = new Map<string, FileCoverage>();
	let file: string | undefined;
	let lf = 0;
	let lh = 0;
	for (const line of text.split("\n")) {
		if (line.startsWith("SF:")) {
			file = path.resolve(root, line.slice(3));
			lf = 0;
			lh = 0;
		} else if (line.startsWith("LF:")) {
			lf = Number(line.slice(3));
		} else if (line.startsWith("LH:")) {
			lh = Number(line.slice(3));
		} else if (line === "end_of_record" && file) {
			records.set(file, { lf, lh });
			file = undefined;
		}
	}
	return records;
}

const lcovPath = path.join(root, "coverage", "lcov.info");
if (!fs.existsSync(lcovPath)) {
	console.error(`Missing ${path.relative(root, lcovPath)}; run bun test --coverage --coverage-reporter=lcov`);
	process.exit(1);
}

const records = parseLcov(fs.readFileSync(lcovPath, "utf8"));
const failures: string[] = [];
let totalLf = 0;
let totalLh = 0;

for (const file of walk(path.join(root, "src"))) {
	const relative = path.relative(root, file);
	const record = records.get(file);
	if (!record) {
		failures.push(`${relative}: not loaded by tests`);
		continue;
	}
	totalLf += record.lf;
	totalLh += record.lh;
	const percent = record.lf === 0 ? 100 : (record.lh / record.lf) * 100;
	console.log(`${relative.padEnd(16)} ${percent.toFixed(2).padStart(6)}%  (${record.lh}/${record.lf})`);
	if (percent < threshold) {
		failures.push(`${relative}: ${percent.toFixed(2)}% < ${threshold}%`);
	}
}

const overall = totalLf === 0 ? 100 : (totalLh / totalLf) * 100;
console.log(`overall${"".padEnd(10)} ${overall.toFixed(2).padStart(6)}%  (${totalLh}/${totalLf})`);
if (overall < threshold) {
	failures.push(`overall: ${overall.toFixed(2)}% < ${threshold}%`);
}

if (failures.length > 0) {
	console.error(`\nCoverage below ${threshold}%:`);
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
console.log(`\nCoverage threshold ${threshold}% met.`);
