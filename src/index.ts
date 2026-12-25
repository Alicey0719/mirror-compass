import configText from "../config.yaml";
import { createApp } from "./app";
import { parseConfig } from "./config";

// 設定に誤りがあると、ここで例外になりデプロイが失敗する（動作中のものはそのまま残る）
export default createApp(parseConfig(configText), (url, init) => fetch(url, init));
