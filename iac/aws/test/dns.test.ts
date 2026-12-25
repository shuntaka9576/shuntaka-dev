import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { GlobalDnsStack } from '../lib/dns/global-dns-stack.js';
import { VirginiaCertificateStack } from '../lib/dns/virginia-certificate-stack.js';
import { applyVirginiaCertificateSuppressions } from '../lib/nag-suppressions.js';

const expectNoNagErrors = (stack: cdk.Stack): void => {
  const report = new AwsSolutionsChecks(undefined, { verbose: true }).validateScope(stack);
  expect(report.violations).toEqual([]);
};

describe('GlobalDnsStack', () => {
  it('snapshot', () => {
    const app = new cdk.App();
    const stack = new GlobalDnsStack(app, 'TestGlobalDnsStack', {
      domainName: 'example.com',
      hostedZoneIdParameterName: '/test/hosted-zone-id',
      env: {
        account: '123456789012',
        region: 'ap-northeast-1',
      },
    });

    expectNoNagErrors(stack);

    const template = Template.fromStack(stack);
    expect(template.toJSON()).toMatchSnapshot();
  });
});

describe('VirginiaCertificateStack', () => {
  it('snapshot', () => {
    const app = new cdk.App();
    const stack = new VirginiaCertificateStack(app, 'TestVirginiaCertificateStack', {
      fqdn: 'example.com',
      hostedZoneIdParameterName: '/test/hosted-zone-id',
      hostedZoneParameterRegion: 'ap-northeast-1',
      wildcardCertificateArnParameterName: '/test/virginia/wildcard-certificate-arn',
      env: {
        account: '123456789012',
        region: 'us-east-1',
      },
    });

    applyVirginiaCertificateSuppressions(stack);
    expectNoNagErrors(stack);

    const template = Template.fromStack(stack);
    expect(template.toJSON()).toMatchSnapshot();
  });
});
