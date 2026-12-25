import { createEnvState, evaluateMediaQuery, computeEnvMaskFromMediaQueries, ENV_W, ENV_ROOT_PX } from './audit/src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from './audit/src/viewport-env/dependency-tracker.mjs';

// NOTE: this file lives in main checkout root (dirty tree src may differ).
// For branch-accurate probes we checkout branch files? Instead import via relative to a temp copy next to branch archive.
// We will instead run with branch copy: see shell wrapper that copies this file into /tmp/m137-r/audit/
const env800 = createEnvState({ width: 800, height: 600 });
const cases = [
  ['(600px <= width)', env800],
  ['(width >= 600px)', env800],
  ['(600px <= width <= 800px)', env800],
  ['(400px <= width)', env800],
  ['(min-width: -10px)', env800],
  ['(width <= 800px)', env800],
  ['(800px >= width)', env800],
  ['(400px <= width < 800px)', createEnvState({width:800,height:600})],
  ['(400px <= width < 800px)', createEnvState({width:799,height:600})],
  ['(800px > width)', env800],
  ['(width = 800px)', env800],
  ['(800px = width)', env800],
  ['(min-width: 50vw)', env800],
  ['(50vw <= width)', createEnvState({width:800,height:600})],
  ['(400px <= width <= 800px)', createEnvState({width:400,height:600})],
  ['(400px >= width >= 800px)', env800],
  ['(-10px <= width)', env800],
  ['(width: -5px)', env800],
  ['(400px <= height <= 800px)', createEnvState({width:800,height:600})],
  ['(min-width: 600px)', env800],
  ['(width >= 600px)', env800],
];
for (const [q,e] of cases) {
  console.log(q, 'w='+e.width, 'h='+e.height, '=>', evaluateMediaQuery(q,e), 'mask='+computeEnvMaskFromMediaQueries([q]));
}
console.log('--- masks ---');
console.log('chained width', computeEnvMaskFromMediaQueries(['(400px <= width <= 800px)']), 'ENV_W='+ENV_W);
console.log('neg & W', computeEnvMaskFromMediaQueries(['(min-width: -10px)']) & ENV_W);
console.log('value-first', computeEnvMaskFromMediaQueries(['(600px <= width)']));
console.log('rem mask', computeEnvMaskFromMediaQueries(['(min-width: 40rem)']), 'ROOT='+ENV_ROOT_PX);

console.log('--- instance axis probes ---');
function probe(label, q, instOpts, patch, init={width:800,height:600,rootPx:16,dpr:1}, extra={}) {
  const reg = new EnvDependencyRegistry({ envState: init });
  reg.registerTemplate('t', { mediaQueries: [q], ...extra });
  reg.registerInstance('i', { templateId: 't', ...instOpts });
  const info = reg.instances.get('i');
  console.log('  info:', JSON.stringify(info));
  const res = reg.applyEnvChange(patch);
  const a = res.actions.find(x=>x.instanceId==='i');
  console.log(label, '| changed=', res.changedEnvBits, '| affected=', res.affectedTemplateIds.join(','), '| flips=', JSON.stringify(res.mediaFlips), '| action=', a && a.action, '| reason=', a && a.reason);
  return res;
}
probe('width-only inst + rootPx flip via rem query', '(min-width: 40rem)', {viewportDependencies:['width']}, {rootPx:20});
probe('width-only inst + dpr flip', '(resolution: 2dppx)', {viewportDependencies:['width']}, {dpr:2});
probe('no-dims inst + rootPx', '(min-width: 40rem)', {}, {rootPx:20});
probe('dependsOnViewport:false + rootPx', '(min-width: 40rem)', {dependsOnViewport:false}, {rootPx:20});
probe('width-only inst + width flip', '(min-width: 600px)', {viewportDependencies:['width']}, {width:500});
probe('height-only inst + width flip', '(min-width: 600px)', {viewportDependencies:['height']}, {width:500});
probe('dims [] + width flip', '(min-width: 600px)', {viewportDependencies:[]}, {width:500});
probe('dims [w] + height flip on height tmpl', '(max-height: 850px)', {dims:['w']}, {height:900});
probe('aspect template width-only inst, height change flips aspect', '(aspect-ratio: 4/3)', {viewportDependencies:['width']}, {height:600}, {width:800,height:450,rootPx:16,dpr:1});
probe('vmin template width-only inst, height change', '(max-width: 110vmin)', {viewportDependencies:['width']}, {height:900});
probe('usesRootPx template no-dims inst width change', '', {}, {width:900});
