"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("ruya", {
  postMessage: (msg) => ipcRenderer.send("ruya:message", msg),
});
