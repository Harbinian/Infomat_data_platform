# 前后端接口契约

本目录存放前后端共同评审的 HTTP 接口定义。采用 OpenAPI 3.1，文件使用 UTF-8 编码的 YAML，按 `<module>.openapi.yaml` 命名。模块名用小写英文和连字符。见[数据目录接口 0.0.1](catalog.openapi.yaml)。

## 每份契约写什么

| 内容 | 写法 |
| --- | --- |
| 版本与范围 | `openapi` 标明规范版本，`info.title` 和 `info.version` 标明模块及契约版本。说明用途和适用范围。 |
| 请求 | 在 `paths` 下写相对路径与 HTTP 方法，每个操作使用唯一的 `operationId`。用 `parameters` 区分路径、查询和请求头参数，用 `requestBody` 描述请求体。 |
| 字段 | 写明英文名称、中文含义、类型、是否必填、能否为 null、范围或枚举。日期、金额等还需说明时区、单位或精度。共用结构放在 `components.schemas`。 |
| 响应 | 在 `responses` 下分列成功和可能的失败状态码、返回结构与合成示例。说明空结果、错误码含义及调用方处理方式。 |
| 访问条件 | 用 `security` 声明认证要求，说明权限和数据范围。只写认证方式，示例不得包含真实地址、令牌、账号或业务数据。 |

## 写法示例

以下示例仅演示契约结构，未提供对应服务。

```yaml
openapi: 3.1.0
info:
  title: 合成示例查询
  version: "0.0.1"
paths:
  /examples/{id}:
    get:
      operationId: getExample
      summary: 按标识查询公开的合成示例
      security: []
      parameters:
        - name: id
          in: path
          description: 示例标识
          required: true
          schema: { type: string, minLength: 1 }
          example: demo
      responses:
        "200":
          description: 找到示例
          content:
            application/json:
              schema:
                type: object
                required: [id]
                properties:
                  id: { type: string, description: 示例标识 }
              example: { id: demo }
        "404":
          description: 示例不存在，响应无正文，调用方提示未找到
```

## 如何协作

变更接口时同步更新契约与版本，标明兼容性、受影响的调用方和验证方法。前后端用相同的合成示例核对请求、成功返回和失败分支。未确认的字段含义、权限或业务判断按 [信息缺口模板](../.github/ISSUE_TEMPLATE/gap_report.md) 记录，待确认后再写入契约。
