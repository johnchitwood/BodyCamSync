'use strict';
const { contextBridge, ipcRenderer, webUtils, webFrame } = require('electron');

const INVOKE = ['dialog:openFolder', 'dialog:openFiles', 'cache:clear', 'compact:start', 'compact:cancel', 'recents:list', 'project:open', 'project:cancelOpen', 'case:add', 'case:removeAdded', 'case:locate', 'case:backup', 'case:restore', 'project:get', 'project:setNudge', 'project:setPrefs', 'proxy:build', 'proxy:cancel', 'proxy:remove', 'disk:free', 'hash:start', 'hash:cancel', 'shell:reveal', 'ui:chrome', 'menu:popup', 'transcript:status', 'transcript:get', 'transcript:start', 'transcript:cancel', 'transcript:downloadModel', 'transcript:export', 'review:get', 'review:save', 'speakers:status', 'speakers:get', 'speakers:start', 'speakers:cancel', 'speakers:downloadModels', 'casework:get', 'casework:set', 'search:all', 'verify:start', 'verify:cancel', 'exhibit:dims', 'exhibit:save', 'exhibit:clip', 'exhibit:still', 'exhibit:cancel', 'doc:save', 'report:get', 'report:save', 'report:pick', 'report:paste', 'report:export', 'vision:status', 'vision:get', 'vision:start', 'vision:cancel', 'vision:downloadModels', 'debug:capture', 'debug:write', 'debug:readB64', 'debug:quit', 'debug:resize'];
const arg = (name) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : '';
};
const EVENTS =['analysis:progress', 'proxy:progress', 'hash:progress', 'transcript:progress', 'transcript:model', 'speakers:progress', 'speakers:model', 'menu:open', 'menu:openFiles', 'menu:addVideos', 'menu:openRecent', 'menu:shortcuts', 'menu:backup', 'menu:restore', 'compact:progress', 'menu:searchAll', 'verify:progress', 'exhibit:progress', 'cases:copied', 'vision:progress', 'vision:model'];

// Advanced menu, Analysis
INVOKE.push('findings:get', 'findings:save', 'findings:sound', 'findings:export', 'listening:status', 'listening:build', 'listening:cancel', 'listening:remove');
EVENTS.push('listening:progress');
INVOKE.push('menu:state');
EVENTS.push('menu:do', 'view:size');
contextBridge.exposeInMainWorld('bcs', {
  invoke: (channel, ...args) => {
    if (!INVOKE.includes(channel)) throw new Error('blocked channel ' + channel);
    return ipcRenderer.invoke(channel, ...args);
  },
  on: (channel, cb) => {
    if (!EVENTS.includes(channel)) throw new Error('blocked channel ' + channel);
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
  pathForFile: (file) => webUtils.getPathForFile(file),
  platform: arg('bcs-platform') || process.platform,
  size: () => webFrame.getZoomFactor(),
  debug: arg('bcs-debug') === '1',
  test: arg('bcs-test') === '1',
  autotest: arg('bcs-autotest') || '',
});
