// cli.go 提供命令行录制模式：不开界面，连上 MQTT 持续把收到的消息写进文件。
// 图形界面程序的 record 子命令和独立的 Linux 命令行程序（cmd/record）都走这里的 Run。
package cli

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/wangli-dev/MsgClient/internal/app"
)

// cliHost 是命令行模式的桌面能力实现：没有界面，对话框、剪贴板这些一律不可用。
type cliHost struct{}

// Headless 说明这是不带界面的运行方式（见 app.HeadlessHost）。
func (cliHost) Headless() bool { return true }

func (cliHost) Emit(string, any) {}
func (cliHost) SaveDialog(string, string, string) (string, error) {
	return "", fmt.Errorf("命令行模式没有文件对话框")
}
func (cliHost) OpenDialog(string) ([]string, error) {
	return nil, fmt.Errorf("命令行模式没有文件对话框")
}
func (cliHost) PickDirectory(string) (string, error) {
	return "", fmt.Errorf("命令行模式没有文件夹对话框")
}
func (cliHost) ClipboardSetText(string)       {}
func (cliHost) ClipboardText() (string, bool) { return "", false }
func (cliHost) ShowInFolder(string) error     { return nil }
func (cliHost) OpenURL(string) error {
	return fmt.Errorf("命令行模式不能打开浏览器")
}
func (cliHost) Quit() {}

// Run 处理 record 子命令，返回进程退出码。args 是子命令名后面的参数；
// dirs 是数据文件放的几个目录，和图形界面共用时录完的连接和录制结果在界面上也看得到。
func Run(args []string, dirs app.DataDirs) int {
	fs := flag.NewFlagSet("record", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	broker := fs.String("broker", "", "MQTT 服务器地址，例如 post-cn-xxx.mqtt.aliyuncs.com:1883")
	clientID := fs.String("client-id", "", "客户端标识。阿里云 MQTT 写成 GroupID@@@设备ID")
	username := fs.String("username", "", "用户名（和 aliyun-ak 二选一）")
	password := fs.String("password", "", "密码（和 aliyun-ak 二选一）")
	ak := fs.String("aliyun-ak", "", "阿里云 AccessKey ID。给了就按阿里云 MQTT 新版签名规则算鉴权，需配合 aliyun-sk 和 aliyun-instance")
	sk := fs.String("aliyun-sk", "", "阿里云 AccessKey Secret")
	instance := fs.String("aliyun-instance", "", "阿里云实例ID（例如 post-cn-xxx），新版签名必填")
	ver := fs.String("version", "5", "MQTT 协议版本：5 或 3.1.1；阿里云云消息队列 MQTT 要用 5")
	clean := fs.Bool("clean", true, "是否使用干净会话；阿里云 MQTT 要开着")
	topics := fs.String("topics", "#", "要录的订阅过滤器，逗号分隔，默认 # 全部")
	qos := fs.Int("qos", 0, "订阅的服务质量等级：0、1、2")
	ssl := fs.Bool("ssl", false, "是否用 TLS 连接（8883 一类的端口要开）")
	insecure := fs.Bool("insecure", false, "跳过证书校验（自签证书时用）")
	duration := fs.String("duration", "", "录制时长，例如 30m、2h；不设则一直录到按 Ctrl+C")
	note := fs.String("note", "", "备注，写在录制文件的开头和结尾")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *broker == "" || *clientID == "" {
		fmt.Fprintln(os.Stderr, "用法: MsgClient record --broker <地址> --client-id <ID> [--aliyun-ak AK --aliyun-sk SK | --username u --password p] [--topics #] [--duration 30m]")
		fmt.Fprintln(os.Stderr, "录制文件写进数据目录下的 recordings 子目录（默认在用户根目录下的 MsgClient，见“设置 → 数据目录”；也可以用环境变量 MSGCLIENT_DATA 指定）")
		return 2
	}

	// 阿里云 MQTT 的签名鉴权：username 是 Signature 加 HMAC-SHA1(SK, 设备ID) 的 Base64，password 放 AccessKey ID
	user, pass := *username, *password
	if *ak != "" || *sk != "" {
		su, sp, err := aliyunSign(*clientID, *ak, *sk, *instance)
		if err != nil {
			fmt.Fprintln(os.Stderr, "阿里云签名失败:", err)
			return 2
		}
		user, pass = su, sp
	}

	// 订阅过滤器拆开，空白项丢掉
	var subs []app.Subscription
	for _, f := range strings.Split(*topics, ",") {
		if f = strings.TrimSpace(f); f != "" {
			subs = append(subs, app.Subscription{Filter: f, QoS: byte(*qos)})
		}
	}
	if len(subs) == 0 {
		subs = []app.Subscription{{Filter: "#", QoS: byte(*qos)}}
	}

	svc, err := app.New(cliHost{}, dirs)
	if err != nil {
		fmt.Fprintln(os.Stderr, "初始化失败:", err)
		return 1
	}
	defer svc.Shutdown()

	conn := app.Connection{
		ID:       "cli-record",
		Name:     "CLI 录制",
		Protocol: app.ProtocolMQTT,
		MQTT: app.MQTTConfig{
			Broker:       *broker,
			ClientID:     *clientID,
			Username:     user,
			Version:      *ver,
			CleanSession: *clean,
		},
		Subscriptions: subs,
	}
	if *ssl {
		conn.MQTT.Broker = "ssl://" + *broker
		conn.MQTT.TLS.Insecure = *insecure
	}
	// 密码存进系统钥匙串，重复运行覆盖同一条配置，不会越积越多
	if err := svc.SaveConnection(conn, pass); err != nil {
		fmt.Fprintln(os.Stderr, "保存连接失败:", err)
		return 1
	}
	info, err := svc.Connect(conn.ID)
	if err != nil {
		fmt.Fprintln(os.Stderr, "连接失败:", err)
		return 1
	}
	fmt.Printf("已连接 %s（%s），订阅 %v\n", *broker, info.State, *topics)

	// 开始录制。TopicScreen 传订阅过滤器，和文件开头的说明保持一致
	state, err := svc.StartRecord(conn.ID, app.RecordOptions{
		Topics: strings.Split(*topics, ","),
		Note:   *note,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "开始录制失败:", err)
		return 1
	}
	fmt.Println("录制开始，文件:", state.Path)

	// 时长到点或 Ctrl+C 停止；期间每 10 秒报一次进度
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	var timer <-chan time.Time
	if *duration != "" {
		d, err := time.ParseDuration(*duration)
		if err != nil {
			fmt.Fprintln(os.Stderr, "duration 要写成 30m、2h 这样的时长:", err)
			svc.StopRecord(conn.ID)
			return 2
		}
		timer = time.After(d)
		fmt.Printf("计划录制 %s\n", d)
	}
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
loop:
	for {
		select {
		case <-sig:
			fmt.Println("收到停止信号")
			break loop
		case <-timer:
			fmt.Println("到达计划时长")
			break loop
		case <-tick.C:
			if st := svc.RecordState(conn.ID); st.On {
				fmt.Printf("进行中: %d 条, %.2f MB, 丢弃 %d\n", st.Messages, float64(st.Bytes)/(1<<20), st.Dropped)
			} else {
				break loop // 录制中途出错自动停了
			}
		}
	}
	final := svc.RecordState(conn.ID)
	svc.StopRecord(conn.ID)
	final = svc.RecordState(conn.ID)
	if final.Err != "" {
		fmt.Fprintln(os.Stderr, "录制中途停止:", final.Err)
	}
	fmt.Printf("录制完成: %d 条, %.2f MB, 丢弃 %d\n文件: %s\n",
		final.Messages, float64(final.Bytes)/(1<<20), final.Dropped, final.Path)
	svc.Disconnect(conn.ID)
	return 0
}

// aliyunSign 按阿里云云消息队列 MQTT 新版（Token 模式， stone-plugin-mqtt-support 同款）算鉴权：
// username 是 "Signature|AccessKey|实例ID"，password 是 Base64(HMAC-SHA1(SK, 完整clientId))。
// clientId 要写成 GroupID@@@设备ID 的形式。
func aliyunSign(clientID, ak, sk, instanceID string) (string, string, error) {
	if ak == "" || sk == "" {
		return "", "", fmt.Errorf("aliyun-ak 和 aliyun-sk 要一起给")
	}
	if instanceID == "" {
		return "", "", fmt.Errorf("新版鉴权要给 aliyun-instance（实例ID，例如 post-cn-xxx）")
	}
	mac := hmac.New(sha1.New, []byte(sk))
	mac.Write([]byte(clientID))
	user := fmt.Sprintf("Signature|%s|%s", ak, instanceID)
	return user, base64.StdEncoding.EncodeToString(mac.Sum(nil)), nil
}
