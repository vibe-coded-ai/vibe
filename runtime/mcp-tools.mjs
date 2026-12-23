// Local mirror of src/services/mcp-extractor.ts's JSDoc-to-schema mapping.
// This file is vendored with the skill, so it cannot import platform code.
function mapType(jsDocType) {
  if (/^(?:\w+\[\]|Array<\s*\w+\s*>)$/i.test(jsDocType)) return 'array';
  const nullable = jsDocType.toLowerCase().match(/^(?:\?(string|number|boolean)|(string|number|boolean)\s*\|\s*null)$/);
  if (nullable) return [nullable[1] || nullable[2], 'null'];
  const typeMap = {
    string: 'string',
    number: 'number',
    boolean: 'boolean',
    object: 'object',
    array: 'array',
    '*': 'string',
  };
  return typeMap[jsDocType.toLowerCase()] || 'string';
}

// The words @mcp-hints takes, each with the MCP tool annotation it sets.
const HINTS = new Map([
  ['read-only', ['readOnlyHint', true]],
  ['destructive', ['destructiveHint', true]],
  ['additive', ['destructiveHint', false]],
  ['idempotent', ['idempotentHint', true]],
  ['closed-world', ['openWorldHint', false]],
  ['open-world', ['openWorldHint', true]],
]);

// A marker starts its own comment line, after an optional `*`. Copies of the
// platform extractor's.
const TITLE_MARKER = /^[ \t]*(?:\*[ \t]*)?@mcp-title\b(.*)/m;
const HINTS_MARKER = /^[ \t]*(?:\*[ \t]*)?@mcp-hints?\b(.*)/gm;

function validateTool(tool) {
  const warnings = [];
  const namePattern = /^[a-z][a-z0-9_]*$/;
  if (!namePattern.test(tool.name)) {
    warnings.push({
      tool: tool.name,
      issue: 'Tool name must be snake_case (lowercase letters, numbers, underscores only)',
      severity: 'error',
    });
  }
  if (!tool.description || tool.description.trim().length === 0) {
    warnings.push({ tool: tool.name, issue: 'Tool description is empty', severity: 'error' });
  }
  if (tool.title?.length > 500) {
    warnings.push({ tool: tool.name, issue: `Tool title too long (${tool.title.length} chars, max 500)`, severity: 'warning' });
  }
  const properties = tool.inputSchema.properties;
  const paramNames = Object.keys(properties);
  if (paramNames.length !== new Set(paramNames).size) {
    warnings.push({ tool: tool.name, issue: 'Tool has duplicate parameter names', severity: 'error' });
  }
  for (const required of tool.inputSchema.required || []) {
    if (!properties[required]) {
      warnings.push({
        tool: tool.name,
        issue: `Required parameter '${required}' not found in properties`,
        severity: 'error',
      });
    }
  }
  return warnings;
}

// Each JSDoc block that holds @mcp-expose, with the code before the next block.
function exposedBlocks(workerSource) {
  const blocks = [];
  let start;
  while ((start = workerSource.indexOf('/**')) !== -1) {
    workerSource = workerSource.slice(start + 3);
    const end = workerSource.indexOf('*/');
    if (end === -1) break;
    const doc = workerSource.slice(0, end);
    workerSource = workerSource.slice(end + 2);
    if (doc.includes('@mcp-expose')) blocks.push({ doc, afterJsDoc: workerSource.split('/**', 1)[0].trimStart() });
  }
  return blocks;
}

// The names of the parameters with a default in the parameter list that starts
// `code`; null when nothing closes the list. A copy of `defaultedParameters` in
// the platform's extractor.
function defaultedParameters(code) {
  const pairs = { '(': ')', '[': ']', '{': '}', "'": "'", '"': '"', '`': '`' };
  const closers = [')'];
  const defaulted = new Set();
  // How many closers are open around a parameter's name: 2 in a destructured object.
  let level = 1;
  // The parameter's own text so far, from the '=' on once it has a default.
  let part = '';
  for (let i = 0; code[i]; i++) {
    const char = code[i];
    const next = code[i + 1];
    const closer = closers[closers.length - 1];
    if (char === closer) {
      closers.pop();
      if (closers.length === 0) return defaulted;
      if (closers.length < level) {
        level = 1;
        part = char;
      }
    } else if (pairs[closer] === closer) {
      if (char === '\\') i++;
      if (closer === '`' && char === '$' && next === '{') {
        closers.push('}');
        i++;
      }
    } else if (char === '/' && (next === '/' || next === '*')) {
      const end = next === '/' ? '\n' : '*/';
      const at = code.indexOf(end, i + 2);
      if (at === -1) return null;
      i = at + end.length - 1;
    } else if (pairs[char]) {
      if (char === '{' && part === '' && closers.length === 1) level = 2;
      closers.push(pairs[char]);
    } else if (closers.length === level) {
      if (char === ',') {
        part = '';
      } else if (char === '=' && next !== '>') {
        const name = /^\w+(?=:|$)/.exec(part);
        if (name) defaulted.add(name[0]);
        part = '=';
      } else if (char.trim()) {
        part += char;
      }
    }
  }
  return null;
}

export function extractToolsWithWarnings(workerSource) {
  const tools = [];
  const warnings = [];
  const readFunctions = new Set();
  const blocks = exposedBlocks(workerSource);

  for (const { doc: markedDoc, afterJsDoc } of blocks) {
    const match = afterJsDoc.match(/^(?:export\s+)?async\s+function\s+(\w+)\s*\(/);
    const defaulted = match && defaultedParameters(afterJsDoc.slice(match[0].length));
    if (!defaulted) continue;
    const name = match[1];
    readFunctions.add(name);

    // The other tags are read without the title's line: a tag name in it is only text.
    const title = markedDoc.match(TITLE_MARKER)?.[1].trim();
    const doc = markedDoc.replace(TITLE_MARKER, '');
    const descMatch = doc.match(/@description\s+(.+)/);
    const description = descMatch?.[1].trim() || `${name} function`;
    const titleProblem = title === '' ? 'it has no text after it'
      : title === undefined && /@mcp-title\b/.test(doc) ? 'it does not start its own comment line' : '';
    if (titleProblem) {
      warnings.push({ tool: name, issue: `@mcp-title on '${name}' was ignored: ${titleProblem}`, severity: 'warning' });
    }

    const hintLists = [...doc.matchAll(HINTS_MARKER)].map((hintMatch) => hintMatch[1]);
    const hintWords = hintLists.join(' ').toLowerCase().split(/[\s,]+/).filter(Boolean);
    const annotations = {};
    let hintProblem = '';
    if (hintLists.length > 0 && hintWords.length === 0) hintProblem = 'it names no hint';
    if (hintLists.length === 0 && /@mcp-hints?\b/.test(doc)) hintProblem = 'it does not start its own comment line';
    for (const word of hintWords) {
      const [key, value] = HINTS.get(word) ?? [];
      if (key === undefined) {
        hintProblem ||= `unknown hint '${word.slice(0, 40)}'`;
      } else {
        if (annotations[key] === !value) hintProblem ||= `'${word}' contradicts another hint`;
        annotations[key] = value;
      }
    }
    if (annotations.readOnlyHint && 'destructiveHint' in annotations) {
      hintProblem ||= 'a read-only tool is neither destructive nor additive';
    }
    if (hintProblem) {
      warnings.push({
        tool: name,
        issue: `@mcp-hints on '${name}' was ignored: ${hintProblem}. Hints: ${[...HINTS.keys()].join(', ')}`,
        severity: 'warning',
      });
    }

    const properties = {};
    const required = [];
    const paramRe = /@param\s+\{(\??\w+(?:\[\]|<\s*\w+\s*>)?(?:\s*\|\s*null)?)\}\s+(\[?\w+\]?)\s*-?\s*(.*)/g;
    let paramMatch;

    while ((paramMatch = paramRe.exec(doc)) !== null) {
      const [, jsType, rawName, paramDesc] = paramMatch;
      const isOptional = rawName.startsWith('[') && rawName.endsWith(']');
      const paramName = isOptional ? rawName.slice(1, -1) : rawName;
      if (paramName === 'env') continue;

      properties[paramName] = {
        type: mapType(jsType),
        description: paramDesc.trim() || paramName,
      };
      const arrayMatch = jsType.match(/^(?:(\w+)\[\]|Array<\s*(\w+)\s*>)$/i);
      if (arrayMatch) {
        const elementType = arrayMatch[1] || arrayMatch[2];
        properties[paramName].items = /^(string|number|boolean|object)$/i.test(elementType)
          ? { type: mapType(elementType) }
          : {};
      }

      if (!isOptional && !defaulted.has(paramName)) required.push(paramName);
    }

    const inputSchema = { type: 'object', properties };
    if (required.length > 0) inputSchema.required = required;
    const tool = {
      name,
      ...(title && { title }),
      description,
      ...(hintWords.length > 0 && !hintProblem && { annotations }),
      inputSchema,
    };
    const toolWarnings = validateTool(tool);
    warnings.push(...toolWarnings);
    if (!toolWarnings.some((warning) => warning.severity === 'error')) tools.push(tool);
  }

  // Keep local startup diagnostics aligned with the platform extractor: an
  // annotation on any other function form, a generic function included, is
  // ignored in production.
  for (const { afterJsDoc } of blocks) {
    const asyncFunctionMatch = afterJsDoc.match(/^(?:export\s+)?async\s+function\s+(\w+)\s*(.?)/);
    if (asyncFunctionMatch && readFunctions.has(asyncFunctionMatch[1])) continue;

    const arrowMatch = afterJsDoc.match(/^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=/);
    const methodMatch = afterJsDoc.match(/^(?:(?:public|private|protected)\s+)?async\s+(\w+)\s*\(/);
    const nonAsyncFunctionMatch = afterJsDoc.match(/^(?:export\s+)?function\s+(\w+)/);
    const name = asyncFunctionMatch?.[1] ?? arrowMatch?.[1] ?? methodMatch?.[1] ?? nonAsyncFunctionMatch?.[1] ?? '<unknown>';

    let form;
    if (arrowMatch) form = 'arrow/variable assignment (const/let/var = async)';
    else if (methodMatch) form = 'class or object method';
    else if (nonAsyncFunctionMatch) form = 'non-async function';
    else if (asyncFunctionMatch?.[2] === '<') form = 'generic function';
    else if (asyncFunctionMatch?.[2] === '(') form = 'parameter list not closed before the next /** comment';
    else form = 'unsupported form';

    warnings.push({
      tool: name,
      issue: `@mcp-expose on '${name}' (${form}) will not be extracted by the platform. ` +
        `Use 'async function ${name}(...)' or 'export async function ${name}(...)' instead.`,
      severity: 'warning',
    });
  }

  return { tools, warnings };
}

export function extractTools(workerSource) {
  return extractToolsWithWarnings(workerSource).tools;
}
