/**
 * air-vnode：纯 JS VirtualDocument 模块（无浏览器 DOM 依赖，浏览器/wx 双可用）。
 *
 * 导入本模块零副作用：不启动浏览器、不访问宿主全局、不挂全局原型。
 * 仅从 air-contracts 引入 DIRTY/NODE_FLAGS/mergeDirtyMask 等契约位掩码，
 * 不重复定义字段偏移。
 *
 * 选择器支持范围：tag、`#id`、`.class`、`[attr]`、`[attr="v"]`、`*`、
 * 后代/子(`>`)/相邻(`+`)/一般兄弟(`~`)组合、逗号列表、
 * `:not(simple)`、`:first-child`、`:last-child`、`:nth-child(正整数)`。
 * 其余伪类抛 TypeError。
 */
export * from './nodes.mjs';
export * from './document.mjs';
export * from './events.mjs';
export * from './query.mjs';
export * from './html-parser.mjs';
export * from './html-builder.mjs';
export * from './serialize.mjs';
export * from './style.mjs';
export * from './helpers.mjs';
export * from '../air-contracts/vnode-contract.mjs';
export { NODE_FLAGS } from '../air-contracts/index.mjs';
