/*
 * Exports:
 * - VIS_SERVED_CONTENT_POLICY: the header policy of pages on the vis origin: anything from that origin, nothing from any other.
 * - VIS_FRAME_SANDBOX/VIS_STANDALONE_SANDBOX: frame sandboxes for served pages (same-origin only with the vis origin,
 *   never the app's) and for standalone documents (opaque).
 * - frameVisDocument: prepend the `window.wb` bridge, seeded with the file's synced control state, the app's palette and
 *   font, who it draws for (VisAudience), the one story a sheet frame focuses, whether it reports settling for a check, its
 *   answer to a check page's layout request (its stories, the control ids it read and what it reported through
 *   `wb.report`), and the `grader` hook answering a grade request (null without one), to a rendered vis document;
 *   standalone pages also get a no-network policy.
 * - hostVisFrame: a page holding one served vis in the card's sandbox, sized by the height it reports, for headless checks,
 *   optionally overriding control values for that page only; its VIS_HOST_SETTLED_GLOBAL promise resolves (VisFrameSettle)
 *   once the frame goes quiet or VIS_FRAME_SETTLE_LIMIT_MS passes, and its VIS_HOST_GRADE_GLOBAL function asks the frame
 *   to grade itself, resolving to the frame's report or null after VIS_FRAME_GRADE_LIMIT_MS.
 *   Its VIS_HOST_LAYOUT_GLOBAL function asks the frame for its page report (VisPage), or null after VIS_FRAME_LAYOUT_LIMIT_MS.
 * - VIS_MAX_REPORTS/VIS_MAX_REPORT_LENGTH: bounds of the problems a page reports through `wb.report`.
 * - hostVisSheet: a page holding one story's sheet: captioned frames in a grid, each under its own control overrides and
 *   marked by VIS_SHEET_FRAME_ATTRIBUTE, whose VIS_HOST_SETTLED_GLOBAL resolves once all of them settle.
 * - visSheetViewport: the viewport a sheet loads in, holding every frame so all of them paint.
 * - VIS_FRAME_GRADE_REQUEST_KIND/VIS_FRAME_GRADE_REPORT_KIND: the check page's grade request and the frame's answer.
 * - VIS_FRAME_LAYOUT_REQUEST_KIND/VIS_FRAME_LAYOUT_REPORT_KIND: the check page's layout request and the frame's answer.
 * - VIS_FRAME_QUIET_MS: how long an agent's check frame must stay unchanged after load to count as settled.
 * - visFrameControlsMessage: the card's message relaying the file's control state into a running frame.
 * - visFrameThemeMessage: the card's message repainting a running frame in the app's palette and font.
 * - acceptVisFrameControl: the control change a frame message may forward to Workbench, or null.
 * - readVisFrameHeight: the clamped content height a frame message reports, or null.
 * - VisReferenceDrag/VisReferenceDragPhase/readVisFrameReferenceDrag/VIS_REFERENCE_DRAG_THRESHOLD_PX: one phase of a story or
 *   question the user drags out of the frame (`wb.dragReference`), forwarded pointer by pointer since native drags cannot
 *   leave a cross-origin frame.
 * - VIS_FRAME_MIN_HEIGHT/VIS_FRAME_MAX_HEIGHT: bounds of a reported frame height, in CSS pixels.
 */
import type { WorkbenchFont, WorkbenchTheme } from "../settings/workbench-setting-definitions";
import {
  VIS_MAX_CONTROL_ID_LENGTH, VIS_MAX_CONTROL_VALUE_LENGTH, VIS_STORY_VIEW_PREFIX, VisReferenceKindSchema, type VisControls, type VisReference,
} from "./vis-contract";

const CONTROL_KIND = "workbench-vis-control";
const CONTROLS_KIND = "workbench-vis-controls";
const HEIGHT_KIND = "workbench-vis-height";
const THEME_KIND = "workbench-vis-theme";
const SETTLED_KIND = "workbench-vis-settled";
const REFERENCE_DRAG_KIND = "workbench-vis-reference-drag";
export const VIS_REFERENCE_DRAG_THRESHOLD_PX = 5;
const MAX_REFERENCE_LABEL_LENGTH = 200;
export const VIS_FRAME_MIN_HEIGHT = 48;
/** Pages sized from the viewport grow with every report; the cap ends that loop. */
export const VIS_FRAME_MAX_HEIGHT = 6_000;
export const VIS_FRAME_QUIET_MS = 500;
/** Pages that never go quiet, such as ones animating through the DOM, are checked anyway after this long. */
export const VIS_FRAME_SETTLE_LIMIT_MS = 10_000;
/** The check page's global holding a promise of how its frame settled. */
export const VIS_HOST_SETTLED_GLOBAL = "workbenchVisSettled";
/** Whether a check page's frame went quiet, or was still changing at the limit. */
export type VisFrameSettle = "quiet" | "busy";
export const VIS_FRAME_GRADE_REQUEST_KIND = "workbench-vis-grade";
export const VIS_FRAME_GRADE_REPORT_KIND = "workbench-vis-grade-report";
/** How long a check page waits for a grade; the frame stops probing well before, so it can still report what it measured. */
export const VIS_FRAME_GRADE_LIMIT_MS = 40_000;
/** The check page's global function asking its frame for a grade. */
export const VIS_HOST_GRADE_GLOBAL = "workbenchVisGrade";
export const VIS_FRAME_LAYOUT_REQUEST_KIND = "workbench-vis-layout";
export const VIS_FRAME_LAYOUT_REPORT_KIND = "workbench-vis-layout-report";
/** The frame reads its layout straight from the DOM, so a frame that never answers is broken, not busy. */
export const VIS_FRAME_LAYOUT_LIMIT_MS = 5_000;
/** The check page's global function asking its frame for its stories, reads and reports (VisPage), resolving null after the limit. */
export const VIS_HOST_LAYOUT_GLOBAL = "workbenchVisLayout";
/** Bounds of what a page reports through `wb.report`. */
export const VIS_MAX_REPORTS = 50;
export const VIS_MAX_REPORT_LENGTH = 500;

// Standalone pages (component previews) have no origin to load from: inline code and embedded data only.
const STANDALONE_CONTENT_POLICY = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:">`;

export const VIS_SERVED_CONTENT_POLICY = "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; base-uri 'self'; form-action 'self'";

export const VIS_FRAME_SANDBOX = "allow-scripts allow-same-origin";
/** Standalone documents have no origin of their own to share, so they stay opaque. */
export const VIS_STANDALONE_SANDBOX = "allow-scripts";

/**
 * An agent's check frame tells its host page once it has loaded, has no pending work, and has then gone quiet: no DOM
 * change, finished resource load, fired timer or finished request for VIS_FRAME_QUIET_MS. A page waiting on a timer or
 * request changes nothing while it waits, so quiet alone would count it settled mid-boot; pending work is any timer due
 * within the settle limit and any fetch or XMLHttpRequest in flight. The bridge runs before the page's own scripts, so
 * it sees every one of them.
 */
const SETTLE_SCRIPT = `var nativeSet=window.setTimeout,nativeClear=window.clearTimeout,pending=0,timers={},quiet=0,loaded=false;`
  + `function bump(){if(!loaded||pending)return;nativeClear(quiet);quiet=nativeSet(function(){post({kind:"${SETTLED_KIND}"});},${VIS_FRAME_QUIET_MS});}`
  + `function track(){pending++;nativeClear(quiet);}function done(){pending--;bump();}`
  + `function once(){var finished=false;track();return function(){if(!finished){finished=true;done();}};}`
  + `window.setTimeout=function(callback,delay){var ms=+delay||0;if(typeof callback!=="function"||ms>${VIS_FRAME_SETTLE_LIMIT_MS})return nativeSet.apply(window,arguments);`
  + `var args=Array.prototype.slice.call(arguments,2);var id=nativeSet(function(){if(!timers[id])return;delete timers[id];`
  + `try{callback.apply(window,args);}finally{done();}},ms);timers[id]=true;track();return id;};`
  + `window.clearTimeout=function(id){if(timers[id]){delete timers[id];done();}return nativeClear.apply(window,arguments);};`
  + `if(typeof window.fetch==="function"){var nativeFetch=window.fetch;window.fetch=function(){var finish=once();var request;`
  + `try{request=nativeFetch.apply(window,arguments);}catch(error){finish();throw error;}request.then(finish,finish);return request;};}`
  + `if(typeof window.XMLHttpRequest==="function"){var nativeSend=window.XMLHttpRequest.prototype.send;`
  + `window.XMLHttpRequest.prototype.send=function(){var finish=once();this.addEventListener("loadend",finish);`
  + `try{return nativeSend.apply(this,arguments);}catch(error){finish();throw error;}};}`
  + `new MutationObserver(bump).observe(root,{subtree:true,childList:true,attributes:true,characterData:true});`
  + `if(typeof PerformanceObserver==="function")new PerformanceObserver(bump).observe({type:"resource"});`
  + `window.addEventListener("load",function(){loaded=true;bump();});`;

/**
 * Browsers never let a native drag leave a cross-origin frame, so the page forwards the pointer instead: past
 * VIS_REFERENCE_DRAG_THRESHOLD_PX it captures the pointer, which keeps its events coming while it is over the card's page,
 * and posts each phase in frame coordinates. The click that ends a drag is swallowed, so a dragged title never toggles.
 */
const DRAG_SCRIPT = `var dragging=false;function dragReference(event,reference){`
  + `if(dragging||!event||event.button!==0||event.pointerType==="touch"||!reference)return;`
  + `var target=event.currentTarget||event.target,pointer=event.pointerId,x0=event.clientX,y0=event.clientY,active=false;dragging=true;`
  + `var ref={kind:String(reference.kind),id:String(reference.id),label:String(reference.label)};`
  + `function send(phase,e){post({kind:"${REFERENCE_DRAG_KIND}",phase:phase,x:e.clientX,y:e.clientY,width:window.innerWidth,reference:ref});}`
  + `function move(e){if(e.pointerId!==pointer)return;if(!active){if(Math.hypot(e.clientX-x0,e.clientY-y0)<${VIS_REFERENCE_DRAG_THRESHOLD_PX})return;`
  + `active=true;try{target.setPointerCapture(pointer);}catch(error){}send("start",e);}e.preventDefault();send("move",e);}`
  + `function swallow(c){c.preventDefault();c.stopPropagation();}`
  + `function stop(e,phase){if(e.pointerId!==pointer)return;dragging=false;window.removeEventListener("pointermove",move,true);`
  + `window.removeEventListener("pointerup",up,true);window.removeEventListener("pointercancel",cancel,true);if(!active)return;send(phase,e);`
  + `window.addEventListener("click",swallow,true);setTimeout(function(){window.removeEventListener("click",swallow,true);},0);}`
  + `function up(e){stop(e,"end");}function cancel(e){stop(e,"cancel");}`
  + `window.addEventListener("pointermove",move,true);window.addEventListener("pointerup",up,true);window.addEventListener("pointercancel",cancel,true);}`;

/**
 * `wb.state` holds the file's synced controls. A page's own `set` updates it at once and posts the JSON text to the card,
 * which stores it; state the card relays (another device, a later reload) replaces it. Values are copy-on-write, so
 * an unchanged control keeps its identity for React's external-store reads. Embedded pages also report their content
 * height, since the opaque-origin frame cannot be measured from outside; `wb.whenSized` runs once the frame has grown
 * to that height, because the resize undoes moments such as an open menu.
 */
/**
 * Every Story section names its questions and states (see vis-sheet's VisLayout); the frame adds each one's current
 * pick and view from its own state, so a sheet varies exactly what the user has not picked. It peeks at values, so only
 * the page's own `wb.state.get` calls count as reads: the ids a read keeps (visPrunedControls).
 */
const LAYOUT_SCRIPT = `function layout(){var stories=[];var nodes=document.querySelectorAll("[data-vis-story]");`
  + `for(var i=0;i<nodes.length;i++){var node=nodes[i];var id=node.getAttribute("data-vis-story");var questions=[],states=[];`
  + `try{questions=JSON.parse(node.getAttribute("data-vis-questions")||"[]");states=JSON.parse(node.getAttribute("data-vis-states")||"[]");}catch(error){}`
  + `var view=peek(${JSON.stringify(VIS_STORY_VIEW_PREFIX)}+id);`
  + `stories.push({id:id,title:node.getAttribute("data-vis-title")||id,view:typeof view==="string"?view:null,states:states,`
  + `questions:questions.filter(function(q){return q&&Array.isArray(q.values)&&q.values.length;}).map(function(q){var picked=peek(q.id);`
  + `return{id:q.id,label:q.label,values:q.values,picked:typeof picked==="string"&&q.values.indexOf(picked)>=0?picked:q.values[0]};})});}`
  + `return{stories:stories,read:Object.keys(read),errors:errors.slice()};}`;

/** `wb.report` collects the page's own problems for an agent's checks: distinct messages only, bounded. */
const REPORT_SCRIPT = `var errors=[];function reportProblem(message){var text=String(message).slice(0,${VIS_MAX_REPORT_LENGTH});`
  + `if(text&&errors.length<${VIS_MAX_REPORTS}&&errors.indexOf(text)<0)errors.push(text);}`;

/**
 * The page's palette and font: an unknown theme keeps the current one; font "theme" (or null) inherits the theme's, and
 * a message without one (from a card predating fonts) keeps the current font.
 */
const APPEARANCE_SCRIPT = `var root=document.documentElement;function appearance(name,font){if(!root)return;`
  + `if(typeof name==="string"&&/^[a-z-]{1,32}$/.test(name))root.setAttribute("data-workbench-theme",name);`
  + `if(font==="theme"||font===null)root.removeAttribute("data-workbench-font");`
  + `else if(typeof font==="string"&&/^[a-z]{1,16}$/.test(font))root.setAttribute("data-workbench-font",font);}`;

const BRIDGE_SCRIPT = (initial: string, theme: WorkbenchTheme | null, font: WorkbenchFont, audience: VisAudience, check: boolean, focus: string | null) => `<script>(function(){function post(m){parent.postMessage(m,"*");}`
  + `${APPEARANCE_SCRIPT}appearance(${JSON.stringify(theme)},${JSON.stringify(font)});`
  + `var has=Object.prototype.hasOwnProperty;var values=${initial};var listeners=[];var read=Object.create(null);`
  + `function notify(){listeners.slice().forEach(function(listener){listener();});}`
  + `function peek(id){return has.call(values,id)?values[id]:undefined;}`
  + `var state=Object.freeze({`
  + `get:function(id){if(typeof id==="string")read[id]=true;return peek(id);},`
  + `set:function(id,value){if(typeof id!=="string"||!id||id.length>${VIS_MAX_CONTROL_ID_LENGTH})throw new TypeError("wb.state.set needs a control id of 1-${VIS_MAX_CONTROL_ID_LENGTH} characters.");`
  + `var json=JSON.stringify(value);if(typeof json!=="string")throw new TypeError("wb.state.set needs a JSON value.");`
  + `if(json.length>${VIS_MAX_CONTROL_VALUE_LENGTH})throw new RangeError("wb.state.set is limited to ${VIS_MAX_CONTROL_VALUE_LENGTH} characters of JSON.");`
  + `var next=Object.assign({},values);next[id]=JSON.parse(json);values=next;notify();post({kind:"${CONTROL_KIND}",id:id,value:json});},`
  + `subscribe:function(listener){listeners.push(listener);return function(){listeners=listeners.filter(function(other){return other!==listener;});};}`
  + `});var grader=null;${DRAG_SCRIPT}${REPORT_SCRIPT}${LAYOUT_SCRIPT}`
  + `var last=-1;var follows=parent!==window&&typeof ResizeObserver==="function";var waiting=[];`
  + `function sized(){return !follows||(last>=0&&Math.abs(innerHeight-Math.min(${VIS_FRAME_MAX_HEIGHT},Math.max(${VIS_FRAME_MIN_HEIGHT},last)))<=1);}`
  + `function release(){if(!waiting.length||!sized())return;var ready=waiting;waiting=[];ready.forEach(function(run){try{run();}catch(error){setTimeout(function(){throw error;});}});}`
  + `window.addEventListener("resize",release);`
  + `window.wb=Object.freeze({state:state,audience:${JSON.stringify(audience)},focus:${JSON.stringify(focus).replaceAll("<", "\\u003c")},`
  + `grader:function(next){grader=typeof next==="function"?next:null;},dragReference:dragReference,report:reportProblem,`
  + `whenSized:function(run){if(typeof run==="function"){waiting.push(run);release();}}});`
  + `window.addEventListener("message",function(event){var data=event.data;if(event.source!==parent||!data)return;`
  + `if(data.kind==="${THEME_KIND}"){appearance(data.theme,data.font);return;}`
  + `if(data.kind==="${VIS_FRAME_LAYOUT_REQUEST_KIND}"){var page={stories:[],read:Object.keys(read),errors:errors.slice()};try{page=layout();}catch(error){}`
  + `post({kind:"${VIS_FRAME_LAYOUT_REPORT_KIND}",page:page});return;}`
  + `if(data.kind==="${VIS_FRAME_GRADE_REQUEST_KIND}"){if(!grader){post({kind:"${VIS_FRAME_GRADE_REPORT_KIND}",report:null});return;}`
  + `Promise.resolve().then(grader).then(function(report){post({kind:"${VIS_FRAME_GRADE_REPORT_KIND}",report:report});},`
  + `function(error){post({kind:"${VIS_FRAME_GRADE_REPORT_KIND}",report:null,error:String(error&&error.message||error).slice(0,500)});});return;}`
  + `if(data.kind!=="${CONTROLS_KIND}"||!data.controls||typeof data.controls!=="object")return;`
  + `var next=Object.assign({},values);var changed=false;`
  + `Object.keys(data.controls).forEach(function(id){var json=data.controls[id];if(typeof json!=="string"||JSON.stringify(next[id])===json)return;`
  + `try{next[id]=JSON.parse(json);changed=true;}catch(error){}});if(changed){values=next;notify();}});`
  + `if(parent===window)return;${check ? SETTLE_SCRIPT : ""}`
  + `if(!follows)return;`
  // The frame grows to the page, so a scrollbar only flashes while it catches up, and its coming and going would resize
  // nested frames (vis previews), closing whatever menu their state opened.
  + `if(root&&root.style)root.style.overflow="hidden";`
  + `function report(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==last){last=h;post({kind:"${HEIGHT_KIND}",height:h});}release();}`
  + `var observer=new ResizeObserver(report);observer.observe(document.documentElement);`
  + `document.addEventListener("DOMContentLoaded",function(){if(document.body)observer.observe(document.body);report();});})();</script>`;

/**
 * Stored values are JSON text that already parsed, so they join as-is. `<` only occurs inside JSON strings, where its
 * escape reads back the same while `</script` and `<!--` can never end or re-nest the bridge element.
 */
function controlsLiteral(controls: VisControls) {
  return `{${Object.entries(controls).map(([id, value]) => `${JSON.stringify(id)}:${value}`).join(",")}}`.replaceAll("<", "\\u003c");
}

/**
 * Who a framed page draws for: the user's card, or the agent's headless checks (transcript previews open every body).
 * An agent's check may also look as the user does.
 */
export type VisAudience = "user" | "agent";

/**
 * The policy and bridge must come before anything the document runs, but after a doctype, which must stay first.
 * `theme` and `font` paint the page in the app's palette and font from its first frame; without a theme the page keeps
 * the default palette.
 * `check` makes the page report when it settles, for an agent's headless check; agent pages always do.
 * Served pages take their policy from the response header instead, which a meta policy could only narrow.
 */
export function frameVisDocument(document: string, controls: VisControls, { audience = "user", check = audience === "agent", focus = null, font = "theme", served = false, theme = null }: {
  audience?: VisAudience; check?: boolean; focus?: string | null; font?: WorkbenchFont; served?: boolean; theme?: WorkbenchTheme | null;
} = {}) {
  const doctype = /^\s*<!doctype[^>]*>/iu.exec(document);
  const head = `${served ? "" : STANDALONE_CONTENT_POLICY}${BRIDGE_SCRIPT(controlsLiteral(controls), theme, font, audience, check, focus)}`;
  return doctype ? `${doctype[0]}${head}${document.slice(doctype[0].length)}` : `${head}${document}`;
}

function attribute(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("\"", "&quot;").replaceAll("<", "&lt;");
}

/**
 * Hosts the page the way the card does, so a check sees the card's origin rules and content height. `controls` replace
 * synced values for this page only, relayed once the frame loads; the host never forwards control changes anywhere.
 */
/**
 * Per frame: relays its control overrides once it loads, follows its reported height, and resolves `settled(frame)` once
 * it goes quiet or the settle limit passes.
 */
const HOST_FRAME_SCRIPT = `function relay(frame,controls){if(Object.keys(controls).length)frame.addEventListener("load",function(){`
  + `frame.contentWindow.postMessage({kind:"${CONTROLS_KIND}",controls:controls},"*");});}`
  + `addEventListener("message",function(event){var data=event.data;if(!data||data.kind!=="${HEIGHT_KIND}"||typeof data.height!=="number"||!isFinite(data.height))return;`
  + `var frames=document.querySelectorAll("iframe");for(var i=0;i<frames.length;i++)if(frames[i].contentWindow===event.source)`
  + `frames[i].style.height=Math.min(${VIS_FRAME_MAX_HEIGHT},Math.max(${VIS_FRAME_MIN_HEIGHT},Math.ceil(data.height)))+"px";});`
  + `function settled(frame){return new Promise(function(resolve){setTimeout(function(){resolve("busy");},${VIS_FRAME_SETTLE_LIMIT_MS});`
  + `addEventListener("message",function(event){if(event.source===frame.contentWindow&&event.data&&event.data.kind==="${SETTLED_KIND}")resolve("quiet");});});}`;

/** Embeds JSON in a script, where `</script` or `<!--` inside a string must not end or re-nest the element. */
function scriptJson(value: unknown) {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

/**
 * Hosts the page the way the card does, so a check sees the card's origin rules and content height. `controls` replace
 * synced values for this page only, relayed once the frame loads; the host never forwards control changes anywhere.
 * Its frame answers grade and layout requests through `ask`, each with its own limit.
 */
export function hostVisFrame(url: string, controls: VisControls = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}iframe{display:block;width:100%;height:${VIS_FRAME_MIN_HEIGHT}px;border:0}</style></head>`
    + `<body><iframe sandbox="${VIS_FRAME_SANDBOX}" src="${attribute(url)}" title="vis"></iframe>`
    + `<script>(function(){${HOST_FRAME_SCRIPT}var frame=document.querySelector("iframe");relay(frame,${scriptJson(controls)});`
    + `window.${VIS_HOST_SETTLED_GLOBAL}=settled(frame);`
    + `function ask(request,report,limit,read){return new Promise(function(resolve){var timer=setTimeout(function(){removeEventListener("message",answer);resolve(null);},limit);`
    + `function answer(event){if(event.source!==frame.contentWindow||!event.data||event.data.kind!==report)return;`
    + `clearTimeout(timer);removeEventListener("message",answer);resolve(read(event.data));}`
    + `addEventListener("message",answer);frame.contentWindow.postMessage({kind:request},"*");});}`
    + `window.${VIS_HOST_GRADE_GLOBAL}=function(){return ask("${VIS_FRAME_GRADE_REQUEST_KIND}","${VIS_FRAME_GRADE_REPORT_KIND}",${VIS_FRAME_GRADE_LIMIT_MS},function(data){`
    + `return{report:data.report===undefined?null:data.report,error:typeof data.error==="string"?data.error:null};});};`
    + `window.${VIS_HOST_LAYOUT_GLOBAL}=function(){return ask("${VIS_FRAME_LAYOUT_REQUEST_KIND}","${VIS_FRAME_LAYOUT_REPORT_KIND}",${VIS_FRAME_LAYOUT_LIMIT_MS},function(data){`
    + `return data.page&&typeof data.page==="object"?data.page:null;});};`
    + `})();</script></body></html>`;
}

/** Space around and between a sheet's frames, in CSS pixels. */
const SHEET_GAP_PX = 16;
/** Room each caption takes above its frame, generously, in CSS pixels. */
const SHEET_CAPTION_PX = 40;
/** Chromium's largest viewport side worth asking for; taller sheets load in parts below it. */
const SHEET_VIEWPORT_LIMIT_PX = 16_384;

/** Marks each sheet frame with its index, so a check can capture one frame alone. */
export const VIS_SHEET_FRAME_ATTRIBUTE = "data-sheet-frame";

/**
 * The viewport a sheet loads in: wide enough for its grid and tall enough for every frame at the frame limit, since
 * Chromium leaves cross-origin frames outside the viewport unpainted until they scroll in.
 */
export function visSheetViewport(count: number, { columns, width }: { columns: number; width: number }) {
  const rows = Math.max(1, Math.ceil(count / columns));
  return {
    width: columns * width + (columns + 1) * SHEET_GAP_PX,
    height: Math.min(SHEET_VIEWPORT_LIMIT_PX, rows * (VIS_FRAME_MAX_HEIGHT + SHEET_CAPTION_PX) + (rows + 1) * SHEET_GAP_PX),
  };
}

/**
 * One story's frames in a grid, `width` px each, every frame captioned and drawn under its own control overrides, like
 * the card would draw it at that width. Its VIS_HOST_SETTLED_GLOBAL resolves "quiet" once every frame went quiet, else
 * "busy" once the slowest reached the settle limit. Page colours follow the emulated colour scheme, as the frames' do.
 */
export function hostVisSheet(frames: ReadonlyArray<{ label: string; url: string; controls: VisControls }>, { columns, width }: { columns: number; width: number }) {
  const cells = frames.map((frame, index) => `<figure><figcaption>${attribute(frame.label)}</figcaption>`
    + `<iframe ${VIS_SHEET_FRAME_ATTRIBUTE}="${index}" sandbox="${VIS_FRAME_SANDBOX}" src="${attribute(frame.url)}" title="${attribute(frame.label)}"></iframe></figure>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>:root{color-scheme:light dark}html,body{margin:0;background:Canvas;color:CanvasText}`
    + `body{width:max-content;display:grid;grid-template-columns:repeat(${columns},${width}px);gap:${SHEET_GAP_PX}px;padding:${SHEET_GAP_PX}px;align-items:start;font:600 13px/1.4 system-ui,sans-serif}`
    + `figure{margin:0}figcaption{padding-bottom:6px;opacity:.75}iframe{display:block;width:100%;height:${VIS_FRAME_MIN_HEIGHT}px;border:0;outline:1px dashed color-mix(in srgb,CanvasText 25%,transparent)}</style></head>`
    + `<body>${cells}<script>(function(){${HOST_FRAME_SCRIPT}var frames=document.querySelectorAll("iframe");var controls=${scriptJson(frames.map(frame => frame.controls))};`
    + `var waits=[];for(var i=0;i<frames.length;i++){relay(frames[i],controls[i]);waits.push(settled(frames[i]));}`
    + `window.${VIS_HOST_SETTLED_GLOBAL}=Promise.all(waits).then(function(all){return all.indexOf("busy")>=0?"busy":"quiet";});`
    + `})();</script></body></html>`;
}

export function visFrameControlsMessage(controls: VisControls) {
  return { kind: CONTROLS_KIND, controls };
}

/** Repaints a running page in the app's new palette and font without reloading it. */
export function visFrameThemeMessage(theme: WorkbenchTheme, font: WorkbenchFont) {
  return { kind: THEME_KIND, theme, font };
}

function messageOf(data: unknown, kind: string): Record<string, unknown> | null {
  return typeof data === "object" && data !== null && "kind" in data && data.kind === kind ? data as Record<string, unknown> : null;
}

/**
 * Frames are sandboxed without same-origin, so their messages carry an opaque origin; the source window is what
 * identifies the card's own frame. Requiring the user in the frame (focused, or pointing at it: wheel and middle-click
 * never focus a frame) means a page can only change state while the user is there, which is a nudge against unattended
 * changes, not proof the user chose: agents read the state as page-set.
 */
export function acceptVisFrameControl(input: { fromOwnFrame: boolean; userInFrame: boolean; data: unknown }): { id: string; value: string } | null {
  if (!input.fromOwnFrame || !input.userInFrame) return null;
  const message = messageOf(input.data, CONTROL_KIND);
  const id = message?.id;
  const value = message?.value;
  if (typeof id !== "string" || !id || id.length > VIS_MAX_CONTROL_ID_LENGTH) return null;
  if (typeof value !== "string" || !value || value.length > VIS_MAX_CONTROL_VALUE_LENGTH) return null;
  try {
    JSON.parse(value);
  } catch {
    return null;
  }
  return { id, value };
}

export type VisReferenceDragPhase = "start" | "move" | "end" | "cancel";
export interface VisReferenceDrag {
  phase: VisReferenceDragPhase;
  /** Pointer position in the frame's own viewport. */
  x: number;
  y: number;
  /** The frame viewport's width in its own pixels, so the card can scale the position onto a scaled frame. */
  width: number;
  reference: VisReference & { label: string };
}
const DRAG_PHASES: readonly VisReferenceDragPhase[] = ["start", "move", "end", "cancel"];

/** One phase of a story or question the user drags out of the card's own frame; a drag only inserts text where the user drops it. */
export function readVisFrameReferenceDrag(input: { fromOwnFrame: boolean; data: unknown }): VisReferenceDrag | null {
  if (!input.fromOwnFrame) return null;
  const message = messageOf(input.data, REFERENCE_DRAG_KIND);
  const phase = DRAG_PHASES.find(candidate => candidate === message?.phase);
  const { x, y, width, reference } = message ?? {};
  if (!phase || typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) return null;
  if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) return null;
  if (typeof reference !== "object" || reference === null) return null;
  const { kind, id, label } = reference as Record<string, unknown>;
  const parsedKind = VisReferenceKindSchema.safeParse(kind);
  if (!parsedKind.success || typeof id !== "string" || !id.trim() || id.length > VIS_MAX_CONTROL_ID_LENGTH) return null;
  if (typeof label !== "string" || !label.trim() || label.length > MAX_REFERENCE_LABEL_LENGTH) return null;
  return { phase, x, y, width, reference: { kind: parsedKind.data, id, label } };
}

/** A height is harmless, so it needs only the card's own frame, not focus. */
export function readVisFrameHeight(input: { fromOwnFrame: boolean; data: unknown }): number | null {
  if (!input.fromOwnFrame) return null;
  const height = messageOf(input.data, HEIGHT_KIND)?.height;
  if (typeof height !== "number" || !Number.isFinite(height)) return null;
  return Math.min(VIS_FRAME_MAX_HEIGHT, Math.max(VIS_FRAME_MIN_HEIGHT, Math.ceil(height)));
}
