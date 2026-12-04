/**
 * The MCP module must load. Its tool descriptions are template literals, and
 * an unescaped backtick inside one has silently taken the whole server down
 * twice; the ordinary suite never imported it, so nothing noticed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

test('the MCP cell tools module loads and describes the vocabulary', async () => {
  const mod = await import('../src/mcp/cells.js');
  assert.equal(typeof mod.registerCellTools, 'function');
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/mcp/cells.js', import.meta.url), 'utf8'));
  for (const name of ['thread', 'loft', 'sweep', 'hole', 'planeOf', 'console.log', 'sk.saved()']) {
    assert.ok(src.includes(name), `CELL_API mentions ${name}`);
  }
});

// Claude Code cuts a tool description near 4,000 characters when the tools are loaded up front (cadgang_cells_ask),
// and the model never learns what fell off. Long reference text goes in cadgang_reference, not in a description.
test('every cell and softgoods tool description arrives whole', async () => {
  const { registerCellTools } = await import('../src/mcp/cells.js'), { registerSoftgoodsTools } = await import('../src/mcp/softgoods.js');
  const tools = [], server = { registerTool: (name, def) => tools.push([name, def.description.length]) };
  registerCellTools(server, {}); registerSoftgoodsTools(server, {});
  assert.ok(tools.length > 17);
  assert.deepEqual(tools.filter(([, n]) => n > 4000), []);
});
