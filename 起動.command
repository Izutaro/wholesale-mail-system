#!/bin/bash
cd "$(dirname "$0")"
echo "=================================="
echo " 卸営業メール管理システム 起動中..."
echo "=================================="
node server.js &
sleep 2
open http://localhost:3000
echo ""
echo "ブラウザが開きます。"
echo "終了するには Ctrl+C を押してください。"
wait
