# 多账号

一个账号 = 一个独立的 `CODEBUDDY_CONFIG_DIR` + `HOME`。CodeBuddy 会把认证文件写在 `HOME` 下，所以两者必须一起隔离：

```bash
wb login --account work     # 公司号
wb login --account personal # 个人号
wb login --account work --phone 13800138000  # 手机号验证码登录
wb accounts use work
```

Agent 里也可以指定：`workbuddy_task(..., account: "personal")`。

不指定时默认 `auto`：由号池按负载挑号，某个号掉登录或被限流会自动换下一个。`wb accounts use` 设的「默认账号」只在显式不启用号池时作为兜底。

### 站点选择

官方 plugin handoff 不再按站点区分登录入口，登录链接统一由官方登录页发放。`--site cn|intl|enterprise|ioa` 作为账号元数据保留（兼容旧命令），不再改变请求地址；凭证里的 `domain` 以登录 token 为准。

