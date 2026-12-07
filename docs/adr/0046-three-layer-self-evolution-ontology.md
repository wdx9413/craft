# ADR-0046：自进化本体按对象、关系、动作三层组织

状态：Accepted

Craft Context 的自进化领域模型按三层组织：**对象层**保存可寻址、可版本化、可审计的记录；**关系层**表达对象之间受类型与范围约束的连接；**动作层**是治理闭环允许的有界动作。这个划分不改变三域存储或现有晋升门禁，只固定术语边界：对象不是动作，关系不是权限，动作不自带执行权。

采用三层是因为仓库里已经出现两套关系词汇（World Relation 的 17 类与 Concept Relation 的 6 类）和多种写入动作（Value Gate 六动作、accumulate/promote/feedback/rollback/global 等）。如果不显式分层，调用方会把概念关系当执行路径、把场景提示当晋升门禁、把动作成功当资产有效。代价是新增记录必须明确落到某一对象和一类概念，模糊内容只能进入 `needs_review` 或 `diagnostic`，不能为了省事直接晋升。

对象层的权威词汇来自 `core/self-evolution/types.ts` 与 `craft-common-ontology`；关系层的两类词汇分别来自 World Model 与 Concept Ontology，互不替代；动作层的权威入口是 Evolution Value Gate 与 governance/global/activation 的受治理操作。Frozen Floor、Core Policy 与 Evaluation Contract 属于约束动作层的外部规则，不属于可演化对象。
