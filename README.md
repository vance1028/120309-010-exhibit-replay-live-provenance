# 低空设备展台直播与回放的来源隔离

## 现场口径

frames 的 source 标记 live/archive，legacy 按 boot/seq 给来件，modern 另给 capture。points 为盒子配置有效起止。views 中 combined 说明各轨须共用参考 base。players 的 loaded 仅表示包到位，visible 是实际显示的轨与版本。tickets 表示观众已实领的剪辑，portable 表示播放器是否支持分轨切换。 mounts 是显示机实际在展位的时间段；tracks 记录能够供某显示轨实际播放的回放片段，references 给比较参考有效范围。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
