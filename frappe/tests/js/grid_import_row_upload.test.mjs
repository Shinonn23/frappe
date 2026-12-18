import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../public/js/frappe/form/grid_import.js", import.meta.url), "utf8")
	.replace("export default class GridImport", "class GridImport");
function setup(import_type = "Insert New Records", existing = []) {
	const events = [];
	const context = {
		__: (text) => text, cstr: (value) => String(value ?? ""), cint: Number, flt: Number,
		frappe: { ui: { toast() {} } },
	};
	vm.runInNewContext(source + "\nglobalThis.GridImport = GridImport;", context);
	const rows = existing;
	const grid = {
		df: { fieldname: "items" },
		frm: {
			doc: { items: rows },
			add_child() { const row = {}; rows.push(row); return row; },
			refresh_field() { events.push("refresh"); },
			dirty() { events.push("dirty"); },
		},
		on_row_upload(row, names, values) {
			events.push({ row: { ...row }, names: [...names], values: [...values] });
		},
	};
	const importer = new context.GridImport(grid);
	importer.state = { import_type, column_map: { 0: "name", 2: "counted_qty", 1: "item_code" }, skipped_rows: new Set() };
	importer.get_mapped_fields = () => [
		{ i: 1, df: { fieldname: "item_code", fieldtype: "Data" } },
		{ i: 2, df: { fieldname: "counted_qty", fieldtype: "Float" } },
	];
	importer.get_import_counts = () => ({ insert: 1, update: 0, skip: 0 });
	return { importer, grid, rows, events };
}

test("import callback gets converted row and corresponding raw mapped values before refresh", () => {
	const { importer, rows, events } = setup();
	importer.apply_rows([["", "ITEM", "0"]]);
	assert.equal(rows[0].counted_qty, 0);
	assert.deepEqual(events[0], { row: { item_code: "ITEM", counted_qty: 0 }, names: ["item_code", "counted_qty"], values: ["ITEM", "0"] });
	assert.deepEqual(events.slice(1), ["refresh", "dirty"]);
});

test("updates invoke callback on existing row while unmatched update IDs are skipped", () => {
	const existing = { name: "ROW", counted_qty: 2 };
	const { importer, rows, events } = setup("Update Existing Records", [existing]);
	importer.apply_rows([["ROW", "ITEM", ""], ["UNKNOWN", "OTHER", "9"]]);
	assert.equal(rows.length, 1);
	assert.equal(events[0].values[1], "");
	assert.equal(events.filter((event) => typeof event === "object").length, 1);
});

test("callback rejection stops refresh and success notification path", () => {
	const { importer, grid, events } = setup();
	grid.on_row_upload = () => { throw new Error("Invalid count"); };
	assert.throws(() => importer.apply_rows([["", "ITEM", "bad"]]), /Invalid count/);
	assert.deepEqual(events, []);
});

test("grids without callback retain normal import behavior", () => {
	const { importer, grid, rows, events } = setup();
	delete grid.on_row_upload;
	importer.apply_rows([["", "ITEM", "3"]]);
	assert.equal(rows[0].counted_qty, 3);
	assert.deepEqual(events, ["refresh", "dirty"]);
});
