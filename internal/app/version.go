package app

// Version 是当前的版本号。发版时要和 build/config.yml、build/windows/info.json、build/darwin/Info.plist 里的版本号一起改，
// 新版本的检查拿它和发布页上的最新版本比（见 update.go）。
const Version = "0.13.0"
